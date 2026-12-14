/*
 * tmnf_relay.c — Universal Actually Portable Executable (APE) Online Relay
 * for TrackMania Nations Forever (WASM)
 *
 * Compiled with Cosmopolitan Libc (cosmocc) + mbedTLS 2.28 LTS into ONE single
 * binary (tmnf-relay.com) that runs natively on Windows (x64), macOS (Apple Silicon
 * + Intel), Linux (x64 + arm64), and BSDs with zero runtime dependencies.
 *
 * Implements the exact wire protocol expected by src/runtime/net_bridge.js:
 *   - HTTP + CORS + Private Network Access (PNA):
 *       GET  /health
 *       GET  /api/local-ip
 *       GET  /api/dns?host=...
 *       POST /api/http-proxy     (supports HTTP + HTTPS including legacy TLS 1.0)
 *   - WebSocket RFC 6455:
 *       GET  /api/net-ws         (multiplexed non-blocking UDP, TCP, TCP listen, async HTTP)
 */

#define _GNU_SOURCE
#include <arpa/inet.h>
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <sys/types.h>
#include <unistd.h>

#include "mbedtls/base64.h"
#include "mbedtls/ctr_drbg.h"
#include "mbedtls/entropy.h"
#include "mbedtls/error.h"
#include "mbedtls/net_sockets.h"
#include "mbedtls/sha1.h"
#include "mbedtls/ssl.h"

#define WS_MAGIC "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

#define BIN_UDP_SEND 1
#define BIN_UDP_DATA 2
#define BIN_TCP_SEND 3
#define BIN_TCP_DATA 4

#define MAX_UDP_SOCKS 64
#define MAX_TCP_SOCKS 64
#define MAX_TCP_SRVS  16
#define MAX_HEADERS   64

/* ---- Dynamic Byte Buffer ---- */
typedef struct {
    uint8_t *data;
    size_t len;
    size_t cap;
} Buf;

static void buf_init(Buf *b) {
    b->data = NULL;
    b->len = 0;
    b->cap = 0;
}

static void buf_free(Buf *b) {
    free(b->data);
    b->data = NULL;
    b->len = 0;
    b->cap = 0;
}

static bool buf_reserve(Buf *b, size_t extra) {
    if (b->len + extra + 1 <= b->cap) return true;
    size_t ncap = b->cap ? b->cap * 2 : 1024;
    while (ncap < b->len + extra + 1) ncap *= 2;
    uint8_t *p = (uint8_t *)realloc(b->data, ncap);
    if (!p) return false;
    b->data = p;
    b->cap = ncap;
    return true;
}

static bool buf_append(Buf *b, const void *src, size_t n) {
    if (!buf_reserve(b, n)) return false;
    if (n > 0) memcpy(b->data + b->len, src, n);
    b->len += n;
    b->data[b->len] = '\0';
    return true;
}

static bool buf_append_str(Buf *b, const char *s) {
    return buf_append(b, s, strlen(s));
}

static bool buf_append_json_str(Buf *b, const char *s) {
    if (!buf_append(b, "\"", 1)) return false;
    if (s) {
        for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
            unsigned char c = *p;
            if (c == '"') { if (!buf_append_str(b, "\\\"")) return false; }
            else if (c == '\\') { if (!buf_append_str(b, "\\\\")) return false; }
            else if (c == '\b') { if (!buf_append_str(b, "\\b")) return false; }
            else if (c == '\f') { if (!buf_append_str(b, "\\f")) return false; }
            else if (c == '\n') { if (!buf_append_str(b, "\\n")) return false; }
            else if (c == '\r') { if (!buf_append_str(b, "\\r")) return false; }
            else if (c == '\t') { if (!buf_append_str(b, "\\t")) return false; }
            else if (c < 0x20) {
                char esc[8];
                snprintf(esc, sizeof(esc), "\\u%04x", c);
                if (!buf_append_str(b, esc)) return false;
            } else {
                if (!buf_append(b, &c, 1)) return false;
            }
        }
    }
    return buf_append(b, "\"", 1);
}

/* ---- Helpers ---- */
static uint32_t ipv4_str_to_u32(const char *ip) {
    if (!ip) return 0;
    if (strncmp(ip, "::ffff:", 7) == 0) ip += 7;
    struct in_addr a;
    if (inet_pton(AF_INET, ip, &a) != 1) return 0;
    return ntohl(a.s_addr);
}

static void u32_to_ipv4_str(uint32_t ip, char out[32]) {
    snprintf(out, 32, "%u.%u.%u.%u",
             (ip >> 24) & 0xFF, (ip >> 16) & 0xFF, (ip >> 8) & 0xFF, ip & 0xFF);
}

static int map_errno_to_wsa(int err) {
    switch (err) {
        case EADDRINUSE:    return 10048;
        case EADDRNOTAVAIL: return 10049;
        case ECONNREFUSED:  return 10061;
        case ETIMEDOUT:     return 10060;
        case ECONNRESET:    return 10054;
        case EHOSTUNREACH:  return 10065;
        case ENETUNREACH:   return 10051;
        case EACCES:        return 10013;
        default:            return 10054;
    }
}

static bool send_all(int fd, const void *data, size_t len) {
    const uint8_t *p = (const uint8_t *)data;
    size_t sent = 0;
    while (sent < len) {
        ssize_t n = send(fd, p + sent, len - sent, 0);
        if (n < 0) {
            if (errno == EINTR) continue;
            if (errno == EAGAIN || errno == EWOULDBLOCK) {
                struct pollfd pfd = { .fd = fd, .events = POLLOUT };
                if (poll(&pfd, 1, 5000) <= 0) return false;
                continue;
            }
            return false;
        }
        if (n == 0) return false;
        sent += (size_t)n;
    }
    return true;
}

static bool spawn_detached_thread(void *(*fn)(void *), void *arg) {
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    pthread_attr_setstacksize(&attr, 2 * 1024 * 1024);
    pthread_t th;
    int rc = pthread_create(&th, &attr, fn, arg);
    pthread_attr_destroy(&attr);
    return rc == 0;
}

static void set_nonblock(int fd) {
    int fl = fcntl(fd, F_GETFL, 0);
    if (fl >= 0) fcntl(fd, F_SETFL, fl | O_NONBLOCK);
}

static void set_nodelay(int fd) {
    int one = 1;
    setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
}

static void set_socket_timeout(int fd, int seconds) {
    struct timeval tv;
    tv.tv_sec = seconds;
    tv.tv_usec = 0;
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
}

static int hex_val(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

static void url_decode(const char *src, char *dst, size_t dst_cap) {
    size_t o = 0;
    for (size_t i = 0; src[i] && o + 1 < dst_cap; i++) {
        if (src[i] == '%' && src[i + 1] && src[i + 2]) {
            int hi = hex_val(src[i + 1]), lo = hex_val(src[i + 2]);
            if (hi >= 0 && lo >= 0) {
                dst[o++] = (char)((hi << 4) | lo);
                i += 2;
                continue;
            }
        } else if (src[i] == '+') {
            dst[o++] = ' ';
            continue;
        }
        dst[o++] = src[i];
    }
    dst[o] = '\0';
}

/* ---- Minimal Safe JSON Field Extractor ---- */
static const char *skip_ws(const char *p) {
    while (p && (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n')) p++;
    return p;
}

static const char *parse_json_string(const char *p, Buf *out) {
    if (!p || *p != '"') return NULL;
    p++;
    while (*p && *p != '"') {
        if (*p == '\\' && p[1]) {
            p++;
            char c = *p++;
            switch (c) {
                case '"':  buf_append(out, "\"", 1); break;
                case '\\': buf_append(out, "\\", 1); break;
                case '/':  buf_append(out, "/", 1); break;
                case 'b':  buf_append(out, "\b", 1); break;
                case 'f':  buf_append(out, "\f", 1); break;
                case 'n':  buf_append(out, "\n", 1); break;
                case 'r':  buf_append(out, "\r", 1); break;
                case 't':  buf_append(out, "\t", 1); break;
                case 'u': {
                    unsigned int cp = 0;
                    for (int i = 0; i < 4 && p[i]; i++) {
                        int hv = hex_val(p[i]);
                        if (hv < 0) break;
                        cp = (cp << 4) | (unsigned int)hv;
                    }
                    if (p[0] && p[1] && p[2] && p[3]) p += 4;
                    if (cp < 0x80) {
                        uint8_t b = (uint8_t)cp;
                        buf_append(out, &b, 1);
                    } else if (cp < 0x800) {
                        uint8_t b[2] = { (uint8_t)(0xC0 | (cp >> 6)), (uint8_t)(0x80 | (cp & 0x3F)) };
                        buf_append(out, b, 2);
                    } else {
                        uint8_t b[3] = {
                            (uint8_t)(0xE0 | (cp >> 12)),
                            (uint8_t)(0x80 | ((cp >> 6) & 0x3F)),
                            (uint8_t)(0x80 | (cp & 0x3F)),
                        };
                        buf_append(out, b, 3);
                    }
                    break;
                }
                default: buf_append(out, &c, 1); break;
            }
        } else {
            buf_append(out, p++, 1);
        }
    }
    return (*p == '"') ? p + 1 : NULL;
}

static const char *skip_json_value(const char *p) {
    p = skip_ws(p);
    if (!p || !*p) return p;
    if (*p == '"') {
        p++;
        while (*p && *p != '"') {
            if (*p == '\\' && p[1]) p += 2;
            else p++;
        }
        return *p == '"' ? p + 1 : p;
    }
    if (*p == '{' || *p == '[') {
        char open = *p, close = (open == '{') ? '}' : ']';
        int depth = 1;
        p++;
        while (*p && depth > 0) {
            if (*p == '"') { p = skip_json_value(p); continue; }
            if (*p == open) depth++;
            else if (*p == close) depth--;
            p++;
        }
        return p;
    }
    while (*p && *p != ',' && *p != '}' && *p != ']' && *p != ' ' && *p != '\t' && *p != '\r' && *p != '\n') p++;
    return p;
}

/* Find top-level key inside a JSON object string `{...}`; returns pointer to value or NULL */
static const char *json_find_key(const char *json, const char *key) {
    const char *p = skip_ws(json);
    if (!p || *p != '{') return NULL;
    p++;
    while (*p) {
        p = skip_ws(p);
        if (*p == '}') return NULL;
        if (*p == ',') { p++; continue; }
        if (*p != '"') return NULL;
        Buf k; buf_init(&k);
        p = parse_json_string(p, &k);
        if (!p) { buf_free(&k); return NULL; }
        p = skip_ws(p);
        if (*p != ':') { buf_free(&k); return NULL; }
        p = skip_ws(p + 1);
        bool match = (k.data && strcmp((const char *)k.data, key) == 0);
        buf_free(&k);
        if (match) return p;
        p = skip_json_value(p);
    }
    return NULL;
}

static bool json_get_string(const char *json, const char *key, Buf *out) {
    const char *v = json_find_key(json, key);
    if (!v || *v != '"') return false;
    return parse_json_string(v, out) != NULL;
}

static bool json_get_u64(const char *json, const char *key, uint64_t *out) {
    const char *v = json_find_key(json, key);
    if (!v) return false;
    if (*v == '"') v++;
    if (!(*v == '-' || isdigit((unsigned char)*v))) return false;
    *out = (uint64_t)strtoull(v, NULL, 10);
    return true;
}

static bool json_get_bool(const char *json, const char *key, bool def) {
    const char *v = json_find_key(json, key);
    if (!v) return def;
    if (strncmp(v, "true", 4) == 0) return true;
    if (strncmp(v, "false", 5) == 0) return false;
    return def;
}

/* ---- Local IP & DNS ---- */
static void get_local_lan_info(char host_out[128], char ip_out[32], uint32_t *ip_u32_out) {
    host_out[0] = '\0';
    if (gethostname(host_out, 127) != 0 || host_out[0] == '\0') {
        strcpy(host_out, "tmnf-wasm");
    }
    host_out[127] = '\0';
    strcpy(ip_out, "127.0.0.1");
    *ip_u32_out = 0x7F000001u;

    int s = socket(AF_INET, SOCK_DGRAM, 0);
    if (s >= 0) {
        struct sockaddr_in dst;
        memset(&dst, 0, sizeof(dst));
        dst.sin_family = AF_INET;
        dst.sin_port = htons(53);
        inet_pton(AF_INET, "8.8.8.8", &dst.sin_addr);
        if (connect(s, (struct sockaddr *)&dst, sizeof(dst)) == 0) {
            struct sockaddr_in local;
            socklen_t len = sizeof(local);
            if (getsockname(s, (struct sockaddr *)&local, &len) == 0) {
                char tmp[32];
                if (inet_ntop(AF_INET, &local.sin_addr, tmp, sizeof(tmp))) {
                    uint32_t u = ntohl(local.sin_addr.s_addr);
                    if (u != 0) {
                        strcpy(ip_out, tmp);
                        *ip_u32_out = u;
                    }
                }
            }
        }
        close(s);
    }
}

static bool resolve_host_ipv4(const char *host, char ip_out[32], uint32_t *ip_u32_out) {
    if (!host || !*host) return false;
    if (strcasecmp(host, "localhost") == 0) {
        strcpy(ip_out, "127.0.0.1");
        *ip_u32_out = 0x7F000001u;
        return true;
    }
    char lan_host[128], lan_ip[32];
    uint32_t lan_u32 = 0;
    get_local_lan_info(lan_host, lan_ip, &lan_u32);
    if (strcasecmp(host, lan_host) == 0 || strcasecmp(host, "wasm-pc") == 0) {
        strcpy(ip_out, lan_ip);
        *ip_u32_out = lan_u32;
        return true;
    }
    uint32_t direct = ipv4_str_to_u32(host);
    if (direct != 0 || strcmp(host, "0.0.0.0") == 0) {
        u32_to_ipv4_str(direct, ip_out);
        *ip_u32_out = direct;
        return true;
    }

    struct addrinfo hints, *res = NULL;
    memset(&hints, 0, sizeof(hints));
    hints.ai_family = AF_INET;
    hints.ai_socktype = SOCK_STREAM;
    if (getaddrinfo(host, NULL, &hints, &res) != 0 || !res) return false;
    struct sockaddr_in *sin = (struct sockaddr_in *)res->ai_addr;
    *ip_u32_out = ntohl(sin->sin_addr.s_addr);
    u32_to_ipv4_str(*ip_u32_out, ip_out);
    freeaddrinfo(res);
    return true;
}

/* ---- HTTP / HTTPS (TLS 1.0..1.2 via mbedTLS 2.28) Outbound Proxy ---- */
typedef struct {
    char *k;
    char *v;
} KV;

typedef struct {
    bool ok;
    int status;
    char status_text[64];
    char final_url[2048];
    KV headers[MAX_HEADERS];
    int header_count;
    Buf body;
    int error;
    char error_msg[256];
} HttpProxyRes;

static void http_res_free(HttpProxyRes *r) {
    for (int i = 0; i < r->header_count; i++) {
        free(r->headers[i].k);
        free(r->headers[i].v);
    }
    r->header_count = 0;
    buf_free(&r->body);
}

typedef struct {
    bool is_https;
    char host[256];
    int port;
    char path[2048];
} ParsedUrl;

static bool parse_url(const char *url, ParsedUrl *u) {
    memset(u, 0, sizeof(*u));
    const char *p = url;
    if (strncasecmp(p, "https://", 8) == 0) {
        u->is_https = true;
        u->port = 443;
        p += 8;
    } else if (strncasecmp(p, "http://", 7) == 0) {
        u->is_https = false;
        u->port = 80;
        p += 7;
    } else {
        return false;
    }
    const char *slash = strchr(p, '/');
    const char *qmark = strchr(p, '?');
    const char *host_end = slash ? slash : (qmark ? qmark : p + strlen(p));
    const char *colon = memchr(p, ':', (size_t)(host_end - p));
    size_t hlen = colon ? (size_t)(colon - p) : (size_t)(host_end - p);
    if (hlen == 0 || hlen >= sizeof(u->host)) return false;
    memcpy(u->host, p, hlen);
    u->host[hlen] = '\0';
    if (colon) {
        u->port = atoi(colon + 1);
        if (u->port <= 0 || u->port > 65535) return false;
    }
    if (slash) {
        snprintf(u->path, sizeof(u->path), "%s", slash);
    } else if (qmark) {
        snprintf(u->path, sizeof(u->path), "/%s", qmark);
    } else {
        strcpy(u->path, "/");
    }
    return true;
}

static void resolve_redirect_url(const ParsedUrl *base, const char *loc, char out[2048]) {
    if (strncasecmp(loc, "http://", 7) == 0 || strncasecmp(loc, "https://", 8) == 0) {
        snprintf(out, 2048, "%s", loc);
        return;
    }
    const char *scheme = base->is_https ? "https" : "http";
    char port_part[16] = "";
    if ((base->is_https && base->port != 443) || (!base->is_https && base->port != 80)) {
        snprintf(port_part, sizeof(port_part), ":%d", base->port);
    }
    if (loc[0] == '/') {
        snprintf(out, 2048, "%s://%s%s%s", scheme, base->host, port_part, loc);
    } else {
        const char *last_slash = strrchr(base->path, '/');
        size_t dir_len = last_slash ? (size_t)(last_slash - base->path + 1) : 1;
        snprintf(out, 2048, "%s://%s%s%.*s%s", scheme, base->host, port_part, (int)dir_len, base->path, loc);
    }
}

/* Decode HTTP/1.1 Transfer-Encoding: chunked body */
static void decode_chunked_body(const uint8_t *raw, size_t raw_len, Buf *out) {
    size_t pos = 0;
    while (pos < raw_len) {
        size_t line_end = pos;
        while (line_end + 1 < raw_len && !(raw[line_end] == '\r' && raw[line_end + 1] == '\n')) line_end++;
        if (line_end + 1 >= raw_len) break;
        char num[32];
        size_t nlen = line_end - pos;
        if (nlen >= sizeof(num)) nlen = sizeof(num) - 1;
        memcpy(num, raw + pos, nlen);
        num[nlen] = '\0';
        size_t chunk_sz = (size_t)strtoull(num, NULL, 16);
        pos = line_end + 2;
        if (chunk_sz == 0) break;
        if (pos + chunk_sz > raw_len) chunk_sz = raw_len - pos;
        buf_append(out, raw + pos, chunk_sz);
        pos += chunk_sz;
        if (pos + 1 < raw_len && raw[pos] == '\r' && raw[pos + 1] == '\n') pos += 2;
    }
}

static void execute_http_proxy(
    const char *method,
    const char *url,
    const char *headers_json_obj,
    const uint8_t *req_body,
    size_t req_body_len,
    bool no_auto_redirect,
    int redirects_left,
    HttpProxyRes *out
) {
    memset(out, 0, sizeof(*out));
    buf_init(&out->body);
    snprintf(out->final_url, sizeof(out->final_url), "%s", url ? url : "");

    ParsedUrl u;
    if (!url || !parse_url(url, &u)) {
        out->error = 12005;
        strcpy(out->error_msg, "Invalid URL");
        return;
    }

    char ip[32];
    uint32_t ip_u32 = 0;
    if (!resolve_host_ipv4(u.host, ip, &ip_u32)) {
        out->error = 12007;
        strcpy(out->error_msg, "Name not resolved");
        return;
    }

    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) {
        out->error = 12029;
        strcpy(out->error_msg, "Socket creation failed");
        return;
    }
    set_socket_timeout(fd, 20);

    struct sockaddr_in sin;
    memset(&sin, 0, sizeof(sin));
    sin.sin_family = AF_INET;
    sin.sin_port = htons((uint16_t)u.port);
    sin.sin_addr.s_addr = htonl(ip_u32);
    if (connect(fd, (struct sockaddr *)&sin, sizeof(sin)) != 0) {
        close(fd);
        out->error = (errno == ETIMEDOUT) ? 12002 : 12029;
        snprintf(out->error_msg, sizeof(out->error_msg), "Connect failed (%d)", errno);
        return;
    }

    /* Build HTTP/1.1 request */
    Buf req; buf_init(&req);
    const char *m = (method && *method) ? method : "GET";
    char req_line[2304];
    snprintf(req_line, sizeof(req_line), "%s %s HTTP/1.1\r\n", m, u.path);
    buf_append_str(&req, req_line);

    bool has_host = false, has_ua = false, has_cl = false, has_ae = false, has_conn = false;
    if (headers_json_obj) {
        const char *p = skip_ws(headers_json_obj);
        if (p && *p == '{') {
            p++;
            while (*p) {
                p = skip_ws(p);
                if (*p == '}') break;
                if (*p == ',') { p++; continue; }
                if (*p != '"') break;
                Buf k; buf_init(&k);
                p = parse_json_string(p, &k);
                if (!p) { buf_free(&k); break; }
                p = skip_ws(p);
                if (*p != ':') { buf_free(&k); break; }
                p = skip_ws(p + 1);
                Buf v; buf_init(&v);
                if (*p == '"') p = parse_json_string(p, &v);
                else p = skip_json_value(p);
                if (k.data && v.data) {
                    const char *ks = (const char *)k.data;
                    if (strcasecmp(ks, "host") == 0) has_host = true;
                    if (strcasecmp(ks, "user-agent") == 0) has_ua = true;
                    if (strcasecmp(ks, "content-length") == 0) has_cl = true;
                    if (strcasecmp(ks, "accept-encoding") == 0) has_ae = true;
                    if (strcasecmp(ks, "connection") == 0) has_conn = true;
                    buf_append_str(&req, ks);
                    buf_append_str(&req, ": ");
                    buf_append_str(&req, (const char *)v.data);
                    buf_append_str(&req, "\r\n");
                }
                buf_free(&k);
                buf_free(&v);
            }
        }
    }
    if (!has_host) {
        char hbuf[300];
        if ((u.is_https && u.port != 443) || (!u.is_https && u.port != 80))
            snprintf(hbuf, sizeof(hbuf), "Host: %s:%d\r\n", u.host, u.port);
        else
            snprintf(hbuf, sizeof(hbuf), "Host: %s\r\n", u.host);
        buf_append_str(&req, hbuf);
    }
    if (!has_ua) buf_append_str(&req, "User-Agent: GameBox\r\n");
    if (!has_ae) buf_append_str(&req, "Accept-Encoding: identity\r\n");
    if (!has_conn) buf_append_str(&req, "Connection: close\r\n");
    if (req_body && req_body_len > 0 && !has_cl) {
        char clbuf[64];
        snprintf(clbuf, sizeof(clbuf), "Content-Length: %zu\r\n", req_body_len);
        buf_append_str(&req, clbuf);
    }
    buf_append_str(&req, "\r\n");
    if (req_body && req_body_len > 0) {
        buf_append(&req, req_body, req_body_len);
    }

    Buf raw_resp; buf_init(&raw_resp);
    bool io_ok = false;

    if (u.is_https) {
        mbedtls_net_context net_ctx;
        mbedtls_ssl_context ssl;
        mbedtls_ssl_config conf;
        mbedtls_entropy_context entropy;
        mbedtls_ctr_drbg_context ctr_drbg;

        mbedtls_net_init(&net_ctx);
        mbedtls_ssl_init(&ssl);
        mbedtls_ssl_config_init(&conf);
        mbedtls_entropy_init(&entropy);
        mbedtls_ctr_drbg_init(&ctr_drbg);

        net_ctx.fd = fd;
        const char *pers = "tmnf_relay";
        int ret = mbedtls_ctr_drbg_seed(&ctr_drbg, mbedtls_entropy_func, &entropy,
                                        (const unsigned char *)pers, strlen(pers));
        if (ret == 0) ret = mbedtls_ssl_config_defaults(&conf, MBEDTLS_SSL_IS_CLIENT,
                                                        MBEDTLS_SSL_TRANSPORT_STREAM,
                                                        MBEDTLS_SSL_PRESET_DEFAULT);
        if (ret == 0) {
            /* Enable legacy TLS 1.0..1.2 for 2008 Nadeo master servers (game2.trackmaniaforever.com:443) */
            mbedtls_ssl_conf_min_version(&conf, MBEDTLS_SSL_MAJOR_VERSION_3, MBEDTLS_SSL_MINOR_VERSION_1);
            mbedtls_ssl_conf_authmode(&conf, MBEDTLS_SSL_VERIFY_NONE);
            mbedtls_ssl_conf_rng(&conf, mbedtls_ctr_drbg_random, &ctr_drbg);
            ret = mbedtls_ssl_setup(&ssl, &conf);
        }
        if (ret == 0) {
            mbedtls_ssl_set_hostname(&ssl, u.host);
            mbedtls_ssl_set_bio(&ssl, &net_ctx, mbedtls_net_send, mbedtls_net_recv, NULL);
            while ((ret = mbedtls_ssl_handshake(&ssl)) != 0) {
                if (ret != MBEDTLS_ERR_SSL_WANT_READ && ret != MBEDTLS_ERR_SSL_WANT_WRITE) break;
            }
        }
        if (ret == 0) {
            size_t sent = 0;
            while (sent < req.len) {
                int w = mbedtls_ssl_write(&ssl, req.data + sent, req.len - sent);
                if (w > 0) sent += (size_t)w;
                else if (w != MBEDTLS_ERR_SSL_WANT_READ && w != MBEDTLS_ERR_SSL_WANT_WRITE) { ret = w; break; }
            }
        }
        if (ret == 0) {
            uint8_t chunk[16384];
            while (true) {
                int r = mbedtls_ssl_read(&ssl, chunk, sizeof(chunk));
                if (r > 0) {
                    if (!buf_append(&raw_resp, chunk, (size_t)r)) break;
                } else if (r == 0 || r == MBEDTLS_ERR_SSL_PEER_CLOSE_NOTIFY) {
                    io_ok = true;
                    break;
                } else if (r == MBEDTLS_ERR_SSL_WANT_READ || r == MBEDTLS_ERR_SSL_WANT_WRITE) {
                    continue;
                } else {
                    if (raw_resp.len > 0) io_ok = true;
                    break;
                }
            }
        } else {
            out->error = 12029;
            snprintf(out->error_msg, sizeof(out->error_msg), "TLS error -0x%04x", (unsigned)(-ret));
        }

        mbedtls_ssl_close_notify(&ssl);
        mbedtls_ssl_free(&ssl);
        mbedtls_ssl_config_free(&conf);
        mbedtls_ctr_drbg_free(&ctr_drbg);
        mbedtls_entropy_free(&entropy);
        close(fd);
    } else {
        if (send_all(fd, req.data, req.len)) {
            uint8_t chunk[16384];
            while (true) {
                ssize_t r = recv(fd, chunk, sizeof(chunk), 0);
                if (r > 0) {
                    if (!buf_append(&raw_resp, chunk, (size_t)r)) break;
                } else if (r == 0) {
                    io_ok = true;
                    break;
                } else if (errno == EINTR) {
                    continue;
                } else {
                    if (raw_resp.len > 0) io_ok = true;
                    else {
                        out->error = (errno == EAGAIN || errno == EWOULDBLOCK || errno == ETIMEDOUT) ? 12002 : 12030;
                        snprintf(out->error_msg, sizeof(out->error_msg), "Read error (%d)", errno);
                    }
                    break;
                }
            }
        } else {
            out->error = 12029;
            strcpy(out->error_msg, "Write failed");
        }
        close(fd);
    }
    buf_free(&req);

    if (!io_ok || raw_resp.len < 12) {
        if (out->error == 0) { out->error = 12030; strcpy(out->error_msg, "Empty HTTP response"); }
        buf_free(&raw_resp);
        return;
    }

    /* Split HTTP response headers and body */
    uint8_t *hdr_end = NULL;
    for (size_t i = 0; i + 3 < raw_resp.len; i++) {
        if (raw_resp.data[i] == '\r' && raw_resp.data[i + 1] == '\n' &&
            raw_resp.data[i + 2] == '\r' && raw_resp.data[i + 3] == '\n') {
            hdr_end = raw_resp.data + i;
            break;
        }
    }
    if (!hdr_end) {
        out->error = 12152;
        strcpy(out->error_msg, "Malformed HTTP response");
        buf_free(&raw_resp);
        return;
    }

    size_t hdr_len = (size_t)(hdr_end - raw_resp.data);
    uint8_t *body_ptr = hdr_end + 4;
    size_t body_len = raw_resp.len - hdr_len - 4;

    /* Parse status line */
    char *hdr_copy = (char *)malloc(hdr_len + 1);
    memcpy(hdr_copy, raw_resp.data, hdr_len);
    hdr_copy[hdr_len] = '\0';

    char *line = hdr_copy;
    char *eol = strstr(line, "\r\n");
    if (eol) *eol = '\0';
    int status = 200;
    strcpy(out->status_text, "OK");
    char *sp1 = strchr(line, ' ');
    if (sp1) {
        status = atoi(sp1 + 1);
        char *sp2 = strchr(sp1 + 1, ' ');
        if (sp2) snprintf(out->status_text, sizeof(out->status_text), "%s", sp2 + 1);
    }
    out->status = status;

    bool is_chunked = false;
    char location[2048] = "";

    if (eol) {
        line = eol + 2;
        while (*line) {
            eol = strstr(line, "\r\n");
            if (eol) *eol = '\0';
            char *colon = strchr(line, ':');
            if (colon && out->header_count < MAX_HEADERS) {
                *colon = '\0';
                char *k = line;
                char *v = colon + 1;
                while (*v == ' ' || *v == '\t') v++;
                for (char *c = k; *c; c++) *c = (char)tolower((unsigned char)*c);
                if (strcmp(k, "transfer-encoding") == 0 && strcasestr(v, "chunked")) {
                    is_chunked = true;
                }
                if (strcmp(k, "location") == 0) {
                    snprintf(location, sizeof(location), "%s", v);
                }
                /* Merge duplicate headers with ", " */
                bool merged = false;
                for (int i = 0; i < out->header_count; i++) {
                    if (strcmp(out->headers[i].k, k) == 0) {
                        size_t nl = strlen(out->headers[i].v) + 2 + strlen(v) + 1;
                        char *nv = (char *)realloc(out->headers[i].v, nl);
                        if (nv) {
                            strcat(nv, ", ");
                            strcat(nv, v);
                            out->headers[i].v = nv;
                        }
                        merged = true;
                        break;
                    }
                }
                if (!merged) {
                    out->headers[out->header_count].k = strdup(k);
                    out->headers[out->header_count].v = strdup(v);
                    out->header_count++;
                }
            }
            if (!eol) break;
            line = eol + 2;
        }
    }
    free(hdr_copy);

    /* Follow redirects unless disabled */
    if (!no_auto_redirect && redirects_left > 0 && location[0] &&
        (status == 301 || status == 302 || status == 303 || status == 307 || status == 308)) {
        char next_url[2048];
        resolve_redirect_url(&u, location, next_url);
        const char *next_method = (status == 303 || ((status == 301 || status == 302) && strcasecmp(m, "POST") == 0))
                                  ? "GET" : m;
        bool drop_body = (strcasecmp(next_method, "GET") == 0);
        buf_free(&raw_resp);
        http_res_free(out);
        execute_http_proxy(next_method, next_url, headers_json_obj,
                           drop_body ? NULL : req_body, drop_body ? 0 : req_body_len,
                           no_auto_redirect, redirects_left - 1, out);
        return;
    }

    if (is_chunked) {
        decode_chunked_body(body_ptr, body_len, &out->body);
    } else {
        buf_append(&out->body, body_ptr, body_len);
    }
    buf_free(&raw_resp);
    out->ok = true;
}

static void serialize_http_res_json(Buf *j, bool with_op, uint32_t id, const HttpProxyRes *r) {
    buf_append_str(j, "{");
    if (with_op) {
        char head[64];
        snprintf(head, sizeof(head), "\"op\":\"http_res\",\"id\":%u,", id);
        buf_append_str(j, head);
    }
    char meta[128];
    snprintf(meta, sizeof(meta), "\"ok\":%s,\"status\":%d,\"statusText\":", r->ok ? "true" : "false", r->status);
    buf_append_str(j, meta);
    buf_append_json_str(j, r->status_text);
    buf_append_str(j, ",\"finalUrl\":");
    buf_append_json_str(j, r->final_url);
    buf_append_str(j, ",\"headers\":{");
    for (int i = 0; i < r->header_count; i++) {
        if (i > 0) buf_append_str(j, ",");
        buf_append_json_str(j, r->headers[i].k);
        buf_append_str(j, ":");
        buf_append_json_str(j, r->headers[i].v);
    }
    buf_append_str(j, "},\"bodyBase64\":\"");
    if (r->body.len > 0) {
        size_t b64_cap = ((r->body.len + 2) / 3) * 4 + 4;
        unsigned char *b64 = (unsigned char *)malloc(b64_cap);
        size_t olen = 0;
        if (b64 && mbedtls_base64_encode(b64, b64_cap, &olen, r->body.data, r->body.len) == 0) {
            buf_append(j, b64, olen);
        }
        free(b64);
    }
    char tail[64];
    snprintf(tail, sizeof(tail), "\",\"error\":%d,\"errorMsg\":", r->error);
    buf_append_str(j, tail);
    buf_append_json_str(j, r->error_msg);
    buf_append_str(j, "}");
}

/* ---- WebSocket Framing ---- */
static bool ws_send_frame_locked(int fd, uint8_t opcode, const uint8_t *payload, size_t len) {
    uint8_t hdr[10];
    size_t hlen = 0;
    hdr[0] = (uint8_t)(0x80u | (opcode & 0x0Fu));
    if (len < 126) {
        hdr[1] = (uint8_t)len;
        hlen = 2;
    } else if (len < 65536) {
        hdr[1] = 126;
        hdr[2] = (uint8_t)((len >> 8) & 0xFF);
        hdr[3] = (uint8_t)(len & 0xFF);
        hlen = 4;
    } else {
        hdr[1] = 127;
        uint64_t l64 = (uint64_t)len;
        for (int i = 0; i < 8; i++) hdr[2 + i] = (uint8_t)((l64 >> (56 - i * 8)) & 0xFF);
        hlen = 10;
    }
    if (!send_all(fd, hdr, hlen)) return false;
    if (len > 0 && !send_all(fd, payload, len)) return false;
    return true;
}

typedef struct {
    int ws_fd;
    pthread_mutex_t send_mu;
    bool alive;
    int refcount;

    struct {
        bool used;
        uint32_t id;
        int fd;
    } udps[MAX_UDP_SOCKS];

    struct {
        bool used;
        uint32_t id;
        int fd;
        bool connecting;
    } tcps[MAX_TCP_SOCKS];

    struct {
        bool used;
        uint32_t id;
        int fd;
    } srvs[MAX_TCP_SRVS];

    uint32_t next_accepted_id;
} WsSession;

static void ws_session_unref(WsSession *s) {
    bool do_free = false;
    pthread_mutex_lock(&s->send_mu);
    s->refcount--;
    if (s->refcount <= 0) do_free = true;
    pthread_mutex_unlock(&s->send_mu);
    if (do_free) {
        pthread_mutex_destroy(&s->send_mu);
        free(s);
    }
}

static void ws_send_text(WsSession *s, const char *txt) {
    pthread_mutex_lock(&s->send_mu);
    if (s->alive) {
        ws_send_frame_locked(s->ws_fd, 0x01, (const uint8_t *)txt, strlen(txt));
    }
    pthread_mutex_unlock(&s->send_mu);
}

static void ws_send_bin(WsSession *s, uint8_t op, uint32_t id, uint32_t ip_u32, uint16_t port,
                        const uint8_t *payload, size_t len) {
    uint8_t *buf = (uint8_t *)malloc(11 + len);
    if (!buf) return;
    buf[0] = op;
    buf[1] = (uint8_t)(id >> 24); buf[2] = (uint8_t)(id >> 16);
    buf[3] = (uint8_t)(id >> 8);  buf[4] = (uint8_t)id;
    buf[5] = (uint8_t)(ip_u32 >> 24); buf[6] = (uint8_t)(ip_u32 >> 16);
    buf[7] = (uint8_t)(ip_u32 >> 8);  buf[8] = (uint8_t)ip_u32;
    buf[9] = (uint8_t)(port >> 8);    buf[10] = (uint8_t)port;
    if (len > 0) memcpy(buf + 11, payload, len);
    pthread_mutex_lock(&s->send_mu);
    if (s->alive) ws_send_frame_locked(s->ws_fd, 0x02, buf, 11 + len);
    pthread_mutex_unlock(&s->send_mu);
    free(buf);
}

/* Async HTTP request thread for WS `http_req` */
typedef struct {
    WsSession *session;
    uint32_t id;
    char *raw_json;
} WsHttpJob;

static void *ws_http_worker(void *arg) {
    WsHttpJob *job = (WsHttpJob *)arg;
    Buf method, url, body_b64;
    buf_init(&method); buf_init(&url); buf_init(&body_b64);
    json_get_string(job->raw_json, "method", &method);
    json_get_string(job->raw_json, "url", &url);
    json_get_string(job->raw_json, "body", &body_b64);
    bool no_redir = json_get_bool(job->raw_json, "noAutoRedirect", false);
    const char *hdrs_ptr = json_find_key(job->raw_json, "headers");

    uint8_t *req_body = NULL;
    size_t req_body_len = 0;
    if (body_b64.len > 0) {
        size_t cap = (body_b64.len * 3) / 4 + 4;
        req_body = (uint8_t *)malloc(cap);
        if (req_body && mbedtls_base64_decode(req_body, cap, &req_body_len, body_b64.data, body_b64.len) != 0) {
            req_body_len = 0;
        }
    }

    HttpProxyRes res;
    execute_http_proxy(
        method.data ? (const char *)method.data : "GET",
        url.data ? (const char *)url.data : "",
        hdrs_ptr, req_body, req_body_len, no_redir, 5, &res
    );

    Buf out_json; buf_init(&out_json);
    serialize_http_res_json(&out_json, true, job->id, &res);
    ws_send_text(job->session, (const char *)out_json.data);

    buf_free(&out_json);
    http_res_free(&res);
    free(req_body);
    buf_free(&method);
    buf_free(&url);
    buf_free(&body_b64);
    free(job->raw_json);
    ws_session_unref(job->session);
    free(job);
    return NULL;
}

static int ws_find_or_create_udp(WsSession *s, uint32_t id, uint16_t port, bool notify) {
    int free_idx = -1;
    for (int i = 0; i < MAX_UDP_SOCKS; i++) {
        if (s->udps[i].used && s->udps[i].id == id) {
            if (!notify) return i;
            close(s->udps[i].fd);
            s->udps[i].used = false;
            free_idx = i;
            break;
        }
        if (!s->udps[i].used && free_idx < 0) free_idx = i;
    }
    if (free_idx < 0) {
        if (notify) {
            char msg[128];
            snprintf(msg, sizeof(msg), "{\"op\":\"udp_bound\",\"id\":%u,\"ok\":false,\"errno\":10024}", id);
            ws_send_text(s, msg);
        }
        return -1;
    }
    int fd = socket(AF_INET, SOCK_DGRAM, 0);
    if (fd < 0) {
        if (notify) {
            char msg[128];
            snprintf(msg, sizeof(msg), "{\"op\":\"udp_bound\",\"id\":%u,\"ok\":false,\"errno\":%d}", id, map_errno_to_wsa(errno));
            ws_send_text(s, msg);
        }
        return -1;
    }
    int one = 1;
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
    setsockopt(fd, SOL_SOCKET, SO_BROADCAST, &one, sizeof(one));
    set_nonblock(fd);

    struct sockaddr_in sin;
    memset(&sin, 0, sizeof(sin));
    sin.sin_family = AF_INET;
    sin.sin_addr.s_addr = htonl(INADDR_ANY);
    sin.sin_port = htons(port);
    if (bind(fd, (struct sockaddr *)&sin, sizeof(sin)) != 0) {
        int err = errno;
        close(fd);
        if (notify) {
            char msg[128];
            snprintf(msg, sizeof(msg), "{\"op\":\"udp_bound\",\"id\":%u,\"ok\":false,\"errno\":%d}", id, map_errno_to_wsa(err));
            ws_send_text(s, msg);
        }
        return -1;
    }
    struct sockaddr_in bound;
    socklen_t blen = sizeof(bound);
    uint16_t bound_port = port;
    if (getsockname(fd, (struct sockaddr *)&bound, &blen) == 0) {
        bound_port = ntohs(bound.sin_port);
    }
    s->udps[free_idx].used = true;
    s->udps[free_idx].id = id;
    s->udps[free_idx].fd = fd;
    if (notify) {
        char msg[128];
        snprintf(msg, sizeof(msg), "{\"op\":\"udp_bound\",\"id\":%u,\"ok\":true,\"port\":%u}", id, bound_port);
        ws_send_text(s, msg);
    }
    return free_idx;
}

static void ws_handle_control(WsSession *s, const char *json) {
    Buf op; buf_init(&op);
    if (!json_get_string(json, "op", &op) || !op.data) { buf_free(&op); return; }
    uint64_t id64 = 0, port64 = 0, ip64 = 0;
    json_get_u64(json, "id", &id64);
    json_get_u64(json, "port", &port64);
    json_get_u64(json, "ipU32", &ip64);
    uint32_t id = (uint32_t)id64;
    uint16_t port = (uint16_t)(port64 & 0xFFFF);
    const char *ops = (const char *)op.data;

    if (strcmp(ops, "udp_bind") == 0) {
        ws_find_or_create_udp(s, id, port, true);
    } else if (strcmp(ops, "udp_close") == 0) {
        for (int i = 0; i < MAX_UDP_SOCKS; i++) {
            if (s->udps[i].used && s->udps[i].id == id) {
                close(s->udps[i].fd);
                s->udps[i].used = false;
            }
        }
    } else if (strcmp(ops, "tcp_connect") == 0) {
        int free_idx = -1;
        for (int i = 0; i < MAX_TCP_SOCKS; i++) {
            if (s->tcps[i].used && s->tcps[i].id == id) {
                close(s->tcps[i].fd);
                s->tcps[i].used = false;
                free_idx = i;
                break;
            }
            if (!s->tcps[i].used && free_idx < 0) free_idx = i;
        }
        Buf ip_str; buf_init(&ip_str);
        uint32_t ip_u32 = (uint32_t)ip64;
        if (json_get_string(json, "ip", &ip_str) && ip_str.data && ip_str.len > 0) {
            uint32_t parsed = ipv4_str_to_u32((const char *)ip_str.data);
            if (parsed != 0) ip_u32 = parsed;
        }
        buf_free(&ip_str);

        if (free_idx < 0) {
            char msg[128];
            snprintf(msg, sizeof(msg), "{\"op\":\"tcp_error\",\"id\":%u,\"errno\":10024,\"duringConnect\":true}", id);
            ws_send_text(s, msg);
        } else {
            int fd = socket(AF_INET, SOCK_STREAM, 0);
            if (fd < 0) {
                char msg[128];
                snprintf(msg, sizeof(msg), "{\"op\":\"tcp_error\",\"id\":%u,\"errno\":%d,\"duringConnect\":true}", id, map_errno_to_wsa(errno));
                ws_send_text(s, msg);
            } else {
                set_nodelay(fd);
                set_nonblock(fd);
                struct sockaddr_in sin;
                memset(&sin, 0, sizeof(sin));
                sin.sin_family = AF_INET;
                sin.sin_port = htons(port);
                sin.sin_addr.s_addr = htonl(ip_u32);
                int r = connect(fd, (struct sockaddr *)&sin, sizeof(sin));
                if (r == 0) {
                    s->tcps[free_idx].used = true;
                    s->tcps[free_idx].id = id;
                    s->tcps[free_idx].fd = fd;
                    s->tcps[free_idx].connecting = false;
                    struct sockaddr_in loc; socklen_t ll = sizeof(loc);
                    char lip[32] = "0.0.0.0"; uint16_t lport = 0;
                    if (getsockname(fd, (struct sockaddr *)&loc, &ll) == 0) {
                        u32_to_ipv4_str(ntohl(loc.sin_addr.s_addr), lip);
                        lport = ntohs(loc.sin_port);
                    }
                    char msg[160];
                    snprintf(msg, sizeof(msg), "{\"op\":\"tcp_connected\",\"id\":%u,\"localIp\":\"%s\",\"localPort\":%u}", id, lip, lport);
                    ws_send_text(s, msg);
                } else if (errno == EINPROGRESS || errno == EWOULDBLOCK) {
                    s->tcps[free_idx].used = true;
                    s->tcps[free_idx].id = id;
                    s->tcps[free_idx].fd = fd;
                    s->tcps[free_idx].connecting = true;
                } else {
                    int err = errno;
                    close(fd);
                    char msg[128];
                    snprintf(msg, sizeof(msg), "{\"op\":\"tcp_error\",\"id\":%u,\"errno\":%d,\"duringConnect\":true}", id, map_errno_to_wsa(err));
                    ws_send_text(s, msg);
                }
            }
        }
    } else if (strcmp(ops, "tcp_listen") == 0) {
        int free_idx = -1;
        for (int i = 0; i < MAX_TCP_SRVS; i++) {
            if (s->srvs[i].used && s->srvs[i].id == id) {
                close(s->srvs[i].fd);
                s->srvs[i].used = false;
                free_idx = i;
                break;
            }
            if (!s->srvs[i].used && free_idx < 0) free_idx = i;
        }
        int fd = (free_idx >= 0) ? socket(AF_INET, SOCK_STREAM, 0) : -1;
        if (fd >= 0) {
            int one = 1;
            setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
            set_nonblock(fd);
            struct sockaddr_in sin;
            memset(&sin, 0, sizeof(sin));
            sin.sin_family = AF_INET;
            sin.sin_addr.s_addr = htonl(INADDR_ANY);
            sin.sin_port = htons(port);
            if (bind(fd, (struct sockaddr *)&sin, sizeof(sin)) == 0 && listen(fd, 16) == 0) {
                struct sockaddr_in loc; socklen_t ll = sizeof(loc);
                uint16_t lport = port;
                if (getsockname(fd, (struct sockaddr *)&loc, &ll) == 0) lport = ntohs(loc.sin_port);
                s->srvs[free_idx].used = true;
                s->srvs[free_idx].id = id;
                s->srvs[free_idx].fd = fd;
                char msg[128];
                snprintf(msg, sizeof(msg), "{\"op\":\"tcp_listen_res\",\"id\":%u,\"ok\":true,\"port\":%u}", id, lport);
                ws_send_text(s, msg);
            } else {
                int err = errno;
                close(fd);
                char msg[128];
                snprintf(msg, sizeof(msg), "{\"op\":\"tcp_listen_res\",\"id\":%u,\"ok\":false,\"errno\":%d}", id, map_errno_to_wsa(err));
                ws_send_text(s, msg);
            }
        }
    } else if (strcmp(ops, "tcp_shutdown") == 0) {
        for (int i = 0; i < MAX_TCP_SOCKS; i++) {
            if (s->tcps[i].used && s->tcps[i].id == id) shutdown(s->tcps[i].fd, SHUT_WR);
        }
    } else if (strcmp(ops, "tcp_close") == 0) {
        for (int i = 0; i < MAX_TCP_SOCKS; i++) {
            if (s->tcps[i].used && s->tcps[i].id == id) {
                close(s->tcps[i].fd);
                s->tcps[i].used = false;
            }
        }
        for (int i = 0; i < MAX_TCP_SRVS; i++) {
            if (s->srvs[i].used && s->srvs[i].id == id) {
                close(s->srvs[i].fd);
                s->srvs[i].used = false;
            }
        }
    } else if (strcmp(ops, "http_req") == 0) {
        WsHttpJob *job = (WsHttpJob *)calloc(1, sizeof(WsHttpJob));
        if (job) {
            pthread_mutex_lock(&s->send_mu);
            s->refcount++;
            pthread_mutex_unlock(&s->send_mu);
            job->session = s;
            job->id = id;
            job->raw_json = strdup(json);
            if (!spawn_detached_thread(ws_http_worker, job)) {
                free(job->raw_json);
                ws_session_unref(s);
                free(job);
            }
        }
    }
    buf_free(&op);
}

static void ws_handle_binary(WsSession *s, const uint8_t *buf, size_t len) {
    if (len < 11) return;
    uint8_t op = buf[0];
    uint32_t id = ((uint32_t)buf[1] << 24) | ((uint32_t)buf[2] << 16) | ((uint32_t)buf[3] << 8) | buf[4];
    uint32_t ip_u32 = ((uint32_t)buf[5] << 24) | ((uint32_t)buf[6] << 16) | ((uint32_t)buf[7] << 8) | buf[8];
    uint16_t port = (uint16_t)(((uint16_t)buf[9] << 8) | buf[10]);
    const uint8_t *payload = buf + 11;
    size_t plen = len - 11;

    if (op == BIN_UDP_SEND) {
        int idx = ws_find_or_create_udp(s, id, 0, false);
        if (idx >= 0) {
            struct sockaddr_in dst;
            memset(&dst, 0, sizeof(dst));
            dst.sin_family = AF_INET;
            dst.sin_addr.s_addr = htonl(ip_u32);
            dst.sin_port = htons(port);
            sendto(s->udps[idx].fd, payload, plen, 0, (struct sockaddr *)&dst, sizeof(dst));
        }
    } else if (op == BIN_TCP_SEND) {
        for (int i = 0; i < MAX_TCP_SOCKS; i++) {
            if (s->tcps[i].used && s->tcps[i].id == id) {
                send_all(s->tcps[i].fd, payload, plen);
                break;
            }
        }
    }
}

static void run_ws_session(int ws_fd, const uint8_t *initial_data, size_t initial_len) {
    WsSession *s = (WsSession *)calloc(1, sizeof(WsSession));
    if (!s) { close(ws_fd); return; }
    s->ws_fd = ws_fd;
    pthread_mutex_init(&s->send_mu, NULL);
    s->alive = true;
    s->refcount = 1;
    s->next_accepted_id = 0x40000000u;

    set_nodelay(ws_fd);
    set_nonblock(ws_fd);

    Buf rx, frag;
    buf_init(&rx); buf_init(&frag);
    uint8_t frag_op = 0;
    if (initial_len > 0) buf_append(&rx, initial_data, initial_len);

    uint8_t *io_buf = (uint8_t *)malloc(65536);
    if (!io_buf) {
        buf_free(&rx);
        buf_free(&frag);
        close(ws_fd);
        ws_session_unref(s);
        return;
    }

    bool running = true;
    while (running) {
        /* Parse any complete WebSocket frames currently in rx */
        while (rx.len >= 2 && running) {
            uint8_t b0 = rx.data[0], b1 = rx.data[1];
            bool fin = (b0 & 0x80) != 0;
            uint8_t opcode = b0 & 0x0F;
            bool masked = (b1 & 0x80) != 0;
            uint64_t plen = b1 & 0x7F;
            size_t off = 2;
            if (plen == 126) {
                if (rx.len < 4) break;
                plen = ((uint64_t)rx.data[2] << 8) | rx.data[3];
                off = 4;
            } else if (plen == 127) {
                if (rx.len < 10) break;
                plen = 0;
                for (int i = 0; i < 8; i++) plen = (plen << 8) | rx.data[2 + i];
                off = 10;
            }
            size_t mask_off = off;
            if (masked) off += 4;
            if (rx.len < off + plen) break;

            uint8_t *payload = (uint8_t *)malloc((size_t)plen + 1);
            if (!payload) { running = false; break; }
            if (plen > 0) memcpy(payload, rx.data + off, (size_t)plen);
            if (masked) {
                for (size_t i = 0; i < (size_t)plen; i++) {
                    payload[i] ^= rx.data[mask_off + (i & 3)];
                }
            }
            payload[plen] = '\0';

            size_t frame_total = off + (size_t)plen;
            memmove(rx.data, rx.data + frame_total, rx.len - frame_total);
            rx.len -= frame_total;

            if (opcode == 0x08) { /* Close */
                pthread_mutex_lock(&s->send_mu);
                ws_send_frame_locked(ws_fd, 0x08, NULL, 0);
                pthread_mutex_unlock(&s->send_mu);
                free(payload);
                running = false;
                break;
            } else if (opcode == 0x09) { /* Ping -> Pong */
                pthread_mutex_lock(&s->send_mu);
                ws_send_frame_locked(ws_fd, 0x0A, payload, (size_t)plen);
                pthread_mutex_unlock(&s->send_mu);
                free(payload);
                continue;
            } else if (opcode == 0x0A) { /* Pong */
                free(payload);
                continue;
            }

            const uint8_t *msg_data = payload;
            size_t msg_len = (size_t)plen;
            uint8_t eff_op = opcode;
            bool used_frag = false;

            if (opcode == 0x00) {
                buf_append(&frag, payload, (size_t)plen);
                free(payload);
                if (!fin) continue;
                msg_data = frag.data;
                msg_len = frag.len;
                eff_op = frag_op;
                used_frag = true;
            } else if (!fin) {
                frag.len = 0;
                frag_op = opcode;
                buf_append(&frag, payload, (size_t)plen);
                free(payload);
                continue;
            }

            if (eff_op == 0x01) {
                ws_handle_control(s, msg_data ? (const char *)msg_data : "");
            } else if (eff_op == 0x02) {
                ws_handle_binary(s, msg_data, msg_len);
            }

            if (used_frag) { frag.len = 0; frag_op = 0; }
            else free(payload);
        }
        if (!running) break;

        /* Build poll set: ws_fd + UDP + TCP + TCP listeners */
        struct pollfd pfds[1 + MAX_UDP_SOCKS + MAX_TCP_SOCKS + MAX_TCP_SRVS];
        int kinds[1 + MAX_UDP_SOCKS + MAX_TCP_SOCKS + MAX_TCP_SRVS];
        int slots[1 + MAX_UDP_SOCKS + MAX_TCP_SOCKS + MAX_TCP_SRVS];
        int nfds = 0;

        pfds[nfds].fd = ws_fd; pfds[nfds].events = POLLIN; pfds[nfds].revents = 0;
        kinds[nfds] = 0; slots[nfds] = 0; nfds++;

        for (int i = 0; i < MAX_UDP_SOCKS; i++) {
            if (!s->udps[i].used) continue;
            pfds[nfds].fd = s->udps[i].fd; pfds[nfds].events = POLLIN; pfds[nfds].revents = 0;
            kinds[nfds] = 1; slots[nfds] = i; nfds++;
        }
        for (int i = 0; i < MAX_TCP_SOCKS; i++) {
            if (!s->tcps[i].used) continue;
            pfds[nfds].fd = s->tcps[i].fd;
            pfds[nfds].events = s->tcps[i].connecting ? POLLOUT : POLLIN;
            pfds[nfds].revents = 0;
            kinds[nfds] = 2; slots[nfds] = i; nfds++;
        }
        for (int i = 0; i < MAX_TCP_SRVS; i++) {
            if (!s->srvs[i].used) continue;
            pfds[nfds].fd = s->srvs[i].fd; pfds[nfds].events = POLLIN; pfds[nfds].revents = 0;
            kinds[nfds] = 3; slots[nfds] = i; nfds++;
        }

        int pr = poll(pfds, (nfds_t)nfds, 50);
        if (pr < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (pr == 0) continue;

        for (int p = 0; p < nfds; p++) {
            short re = pfds[p].revents;
            if (!re) continue;
            int kind = kinds[p], idx = slots[p];

            if (kind == 0) { /* ws_fd */
                if (re & (POLLERR | POLLHUP | POLLNVAL)) { running = false; break; }
                ssize_t n = recv(ws_fd, io_buf, 16384, 0);
                if (n <= 0) {
                    if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR)) continue;
                    running = false;
                    break;
                }
                buf_append(&rx, io_buf, (size_t)n);
            } else if (kind == 1) { /* UDP */
                if (!s->udps[idx].used) continue;
                struct sockaddr_in from; socklen_t flen = sizeof(from);
                ssize_t n = recvfrom(s->udps[idx].fd, io_buf, 65536, 0, (struct sockaddr *)&from, &flen);
                if (n > 0) {
                    ws_send_bin(s, BIN_UDP_DATA, s->udps[idx].id,
                                ntohl(from.sin_addr.s_addr), ntohs(from.sin_port), io_buf, (size_t)n);
                }
            } else if (kind == 2) { /* TCP */
                if (!s->tcps[idx].used) continue;
                uint32_t tid = s->tcps[idx].id;
                int tfd = s->tcps[idx].fd;
                if (s->tcps[idx].connecting) {
                    int so_err = 0; socklen_t elen = sizeof(so_err);
                    getsockopt(tfd, SOL_SOCKET, SO_ERROR, &so_err, &elen);
                    if (so_err != 0) {
                        close(tfd);
                        s->tcps[idx].used = false;
                        char msg[128];
                        snprintf(msg, sizeof(msg), "{\"op\":\"tcp_error\",\"id\":%u,\"errno\":%d,\"duringConnect\":true}", tid, map_errno_to_wsa(so_err));
                        ws_send_text(s, msg);
                    } else {
                        s->tcps[idx].connecting = false;
                        struct sockaddr_in loc; socklen_t ll = sizeof(loc);
                        char lip[32] = "0.0.0.0"; uint16_t lport = 0;
                        if (getsockname(tfd, (struct sockaddr *)&loc, &ll) == 0) {
                            u32_to_ipv4_str(ntohl(loc.sin_addr.s_addr), lip);
                            lport = ntohs(loc.sin_port);
                        }
                        char msg[160];
                        snprintf(msg, sizeof(msg), "{\"op\":\"tcp_connected\",\"id\":%u,\"localIp\":\"%s\",\"localPort\":%u}", tid, lip, lport);
                        ws_send_text(s, msg);
                    }
                } else {
                    ssize_t n = recv(tfd, io_buf, 16384, 0);
                    if (n > 0) {
                        ws_send_bin(s, BIN_TCP_DATA, tid, 0, 0, io_buf, (size_t)n);
                    } else if (n == 0) {
                        char msg[128];
                        snprintf(msg, sizeof(msg), "{\"op\":\"tcp_eof\",\"id\":%u}", tid);
                        ws_send_text(s, msg);
                        close(tfd);
                        s->tcps[idx].used = false;
                        snprintf(msg, sizeof(msg), "{\"op\":\"tcp_closed\",\"id\":%u}", tid);
                        ws_send_text(s, msg);
                    } else if (errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) {
                        int err = errno;
                        close(tfd);
                        s->tcps[idx].used = false;
                        char msg[128];
                        snprintf(msg, sizeof(msg), "{\"op\":\"tcp_error\",\"id\":%u,\"errno\":%d,\"duringConnect\":false}", tid, map_errno_to_wsa(err));
                        ws_send_text(s, msg);
                    }
                }
            } else if (kind == 3) { /* TCP listen accept */
                if (!s->srvs[idx].used) continue;
                struct sockaddr_in peer; socklen_t plen = sizeof(peer);
                int cfd = accept(s->srvs[idx].fd, (struct sockaddr *)&peer, &plen);
                if (cfd >= 0) {
                    int free_slot = -1;
                    for (int k = 0; k < MAX_TCP_SOCKS; k++) {
                        if (!s->tcps[k].used) { free_slot = k; break; }
                    }
                    if (free_slot >= 0) {
                        set_nodelay(cfd);
                        set_nonblock(cfd);
                        uint32_t new_id = s->next_accepted_id++;
                        s->tcps[free_slot].used = true;
                        s->tcps[free_slot].id = new_id;
                        s->tcps[free_slot].fd = cfd;
                        s->tcps[free_slot].connecting = false;
                        char rip[32];
                        u32_to_ipv4_str(ntohl(peer.sin_addr.s_addr), rip);
                        char msg[192];
                        snprintf(msg, sizeof(msg),
                                 "{\"op\":\"tcp_accept\",\"id\":%u,\"newId\":%u,\"remoteIp\":\"%s\",\"remotePort\":%u}",
                                 s->srvs[idx].id, new_id, rip, ntohs(peer.sin_port));
                        ws_send_text(s, msg);
                    } else {
                        close(cfd);
                    }
                }
            }
        }
    }

    pthread_mutex_lock(&s->send_mu);
    s->alive = false;
    pthread_mutex_unlock(&s->send_mu);

    for (int i = 0; i < MAX_UDP_SOCKS; i++) if (s->udps[i].used) close(s->udps[i].fd);
    for (int i = 0; i < MAX_TCP_SOCKS; i++) if (s->tcps[i].used) close(s->tcps[i].fd);
    for (int i = 0; i < MAX_TCP_SRVS; i++)  if (s->srvs[i].used) close(s->srvs[i].fd);
    close(ws_fd);
    free(io_buf);
    buf_free(&rx);
    buf_free(&frag);
    ws_session_unref(s);
}

/* ---- HTTP Server Handler ---- */
static void send_http_json(int fd, int status, const char *status_text, const char *json_body) {
    size_t blen = strlen(json_body);
    char hdr[512];
    int hlen = snprintf(
        hdr, sizeof(hdr),
        "HTTP/1.1 %d %s\r\n"
        "Content-Type: application/json\r\n"
        "Content-Length: %zu\r\n"
        "Cache-Control: no-store\r\n"
        "Access-Control-Allow-Origin: *\r\n"
        "Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n"
        "Access-Control-Allow-Headers: Content-Type, Authorization\r\n"
        "Access-Control-Allow-Private-Network: true\r\n"
        "Connection: close\r\n\r\n",
        status, status_text, blen
    );
    send_all(fd, hdr, (size_t)hlen);
    if (blen > 0) send_all(fd, json_body, blen);
}

static void *client_thread(void *arg) {
    int fd = (int)(intptr_t)arg;
    set_socket_timeout(fd, 15);

    Buf req; buf_init(&req);
    uint8_t tmp[4096];
    ssize_t hdr_end_idx = -1;
    while (req.len < 65536) {
        ssize_t n = recv(fd, tmp, sizeof(tmp), 0);
        if (n <= 0) break;
        buf_append(&req, tmp, (size_t)n);
        for (size_t i = 0; i + 3 < req.len; i++) {
            if (req.data[i] == '\r' && req.data[i + 1] == '\n' &&
                req.data[i + 2] == '\r' && req.data[i + 3] == '\n') {
                hdr_end_idx = (ssize_t)i;
                break;
            }
        }
        if (hdr_end_idx >= 0) break;
    }
    if (hdr_end_idx < 0) {
        buf_free(&req);
        close(fd);
        return NULL;
    }

    size_t hdr_len = (size_t)hdr_end_idx;
    size_t body_off = hdr_len + 4;
    char *hdrs = (char *)malloc(hdr_len + 1);
    memcpy(hdrs, req.data, hdr_len);
    hdrs[hdr_len] = '\0';

    char method[16] = "", raw_url[2048] = "";
    sscanf(hdrs, "%15s %2047s", method, raw_url);

    /* Extract key headers */
    size_t content_len = 0;
    char ws_key[128] = "";
    bool is_ws_upgrade = false;
    char *line = strstr(hdrs, "\r\n");
    while (line) {
        line += 2;
        if (!*line) break;
        char *eol = strstr(line, "\r\n");
        size_t llen = eol ? (size_t)(eol - line) : strlen(line);
        if (llen > 15 && strncasecmp(line, "content-length:", 15) == 0) {
            content_len = (size_t)strtoull(line + 15, NULL, 10);
        } else if (llen > 8 && strncasecmp(line, "upgrade:", 8) == 0) {
            if (strncasecmp(skip_ws(line + 8), "websocket", 9) == 0) is_ws_upgrade = true;
        } else if (llen > 18 && strncasecmp(line, "sec-websocket-key:", 18) == 0) {
            const char *v = skip_ws(line + 18);
            size_t vlen = llen - (size_t)(v - line);
            while (vlen > 0 && (v[vlen - 1] == ' ' || v[vlen - 1] == '\t')) vlen--;
            if (vlen < sizeof(ws_key)) {
                memcpy(ws_key, v, vlen);
                ws_key[vlen] = '\0';
            }
        }
        line = eol;
    }
    free(hdrs);

    /* Split path and query string */
    char url_path[2048], query[2048] = "";
    char *qm = strchr(raw_url, '?');
    if (qm) {
        size_t pl = (size_t)(qm - raw_url);
        memcpy(url_path, raw_url, pl);
        url_path[pl] = '\0';
        snprintf(query, sizeof(query), "%s", qm + 1);
    } else {
        snprintf(url_path, sizeof(url_path), "%s", raw_url);
    }

    if (strcmp(method, "OPTIONS") == 0) {
        const char *resp =
            "HTTP/1.1 204 No Content\r\n"
            "Access-Control-Allow-Origin: *\r\n"
            "Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n"
            "Access-Control-Allow-Headers: Content-Type, Authorization\r\n"
            "Access-Control-Allow-Private-Network: true\r\n"
            "Content-Length: 0\r\n"
            "Connection: close\r\n\r\n";
        send_all(fd, resp, strlen(resp));
        buf_free(&req);
        close(fd);
        return NULL;
    }

    /* WebSocket Upgrade (/api/net-ws) */
    if (is_ws_upgrade && strcmp(url_path, "/api/net-ws") == 0 && ws_key[0]) {
        char concat[256];
        snprintf(concat, sizeof(concat), "%s%s", ws_key, WS_MAGIC);
        unsigned char sha[20];
        mbedtls_sha1_ret((const unsigned char *)concat, strlen(concat), sha);
        unsigned char accept_b64[64];
        size_t alen = 0;
        mbedtls_base64_encode(accept_b64, sizeof(accept_b64), &alen, sha, 20);
        accept_b64[alen] = '\0';

        char upgrade_hdr[512];
        int uhlen = snprintf(
            upgrade_hdr, sizeof(upgrade_hdr),
            "HTTP/1.1 101 Switching Protocols\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            "Sec-WebSocket-Accept: %s\r\n\r\n",
            accept_b64
        );
        send_all(fd, upgrade_hdr, (size_t)uhlen);
        const uint8_t *extra = (req.len > body_off) ? (req.data + body_off) : NULL;
        size_t extra_len = (req.len > body_off) ? (req.len - body_off) : 0;
        uint8_t *extra_copy = NULL;
        if (extra_len > 0) {
            extra_copy = (uint8_t *)malloc(extra_len);
            if (extra_copy) memcpy(extra_copy, extra, extra_len);
        }
        buf_free(&req);
        run_ws_session(fd, extra_copy, extra_copy ? extra_len : 0);
        free(extra_copy);
        return NULL;
    }

    /* Read remaining HTTP POST body if any */
    while (req.len < body_off + content_len && content_len < 64 * 1024 * 1024) {
        ssize_t n = recv(fd, tmp, sizeof(tmp), 0);
        if (n <= 0) break;
        buf_append(&req, tmp, (size_t)n);
    }

    if (strcmp(url_path, "/") == 0 || strcmp(url_path, "/health") == 0) {
        send_http_json(fd, 200, "OK", "{\"ok\":true,\"service\":\"tmnf-wasm-relay\",\"version\":\"1.0.0\",\"portable\":true}");
    } else if (strcmp(url_path, "/api/local-ip") == 0) {
        char host[128], ip[32];
        uint32_t u = 0;
        get_local_lan_info(host, ip, &u);
        Buf j; buf_init(&j);
        buf_append_str(&j, "{\"hostname\":");
        buf_append_json_str(&j, host);
        buf_append_str(&j, ",\"ip\":");
        buf_append_json_str(&j, ip);
        char tail[48];
        snprintf(tail, sizeof(tail), ",\"ipU32\":%u}", u);
        buf_append_str(&j, tail);
        send_http_json(fd, 200, "OK", (const char *)j.data);
        buf_free(&j);
    } else if (strcmp(url_path, "/api/dns") == 0) {
        char host_enc[512] = "", host[512] = "";
        const char *hp = strstr(query, "host=");
        if (hp) {
            hp += 5;
            const char *amp = strchr(hp, '&');
            size_t hl = amp ? (size_t)(amp - hp) : strlen(hp);
            if (hl >= sizeof(host_enc)) hl = sizeof(host_enc) - 1;
            memcpy(host_enc, hp, hl);
            host_enc[hl] = '\0';
            url_decode(host_enc, host, sizeof(host));
        }
        char ip[32]; uint32_t u = 0;
        Buf j; buf_init(&j);
        if (resolve_host_ipv4(host, ip, &u)) {
            buf_append_str(&j, "{\"ok\":true,\"host\":");
            buf_append_json_str(&j, host);
            buf_append_str(&j, ",\"ip\":");
            buf_append_json_str(&j, ip);
            char tail[48];
            snprintf(tail, sizeof(tail), ",\"ipU32\":%u}", u);
            buf_append_str(&j, tail);
        } else {
            buf_append_str(&j, "{\"ok\":false,\"host\":");
            buf_append_json_str(&j, host);
            buf_append_str(&j, "}");
        }
        send_http_json(fd, 200, "OK", (const char *)j.data);
        buf_free(&j);
    } else if (strcmp(url_path, "/api/http-proxy") == 0 && strcmp(method, "POST") == 0) {
        const char *body_str = (req.len > body_off) ? (const char *)(req.data + body_off) : "{}";
        Buf m, u, b64;
        buf_init(&m); buf_init(&u); buf_init(&b64);
        json_get_string(body_str, "method", &m);
        json_get_string(body_str, "url", &u);
        json_get_string(body_str, "body", &b64);
        bool no_redir = json_get_bool(body_str, "noAutoRedirect", false);
        const char *hdrs_obj = json_find_key(body_str, "headers");

        uint8_t *req_body = NULL;
        size_t req_body_len = 0;
        if (b64.len > 0) {
            size_t cap = (b64.len * 3) / 4 + 4;
            req_body = (uint8_t *)malloc(cap);
            if (req_body && mbedtls_base64_decode(req_body, cap, &req_body_len, b64.data, b64.len) != 0) {
                req_body_len = 0;
            }
        }
        HttpProxyRes res;
        execute_http_proxy(
            m.data ? (const char *)m.data : "GET",
            u.data ? (const char *)u.data : "",
            hdrs_obj, req_body, req_body_len, no_redir, 5, &res
        );
        Buf out; buf_init(&out);
        serialize_http_res_json(&out, false, 0, &res);
        send_http_json(fd, 200, "OK", (const char *)out.data);
        buf_free(&out);
        http_res_free(&res);
        free(req_body);
        buf_free(&m); buf_free(&u); buf_free(&b64);
    } else {
        send_http_json(fd, 404, "Not Found", "{\"ok\":false,\"error\":\"Not found\"}");
    }

    buf_free(&req);
    close(fd);
    return NULL;
}

int main(void) {
    signal(SIGPIPE, SIG_IGN);

    const char *port_env = getenv("PORT");
    const char *host_env = getenv("HOST");
    int req_port = port_env ? atoi(port_env) : 8090;
    const char *bind_host = (host_env && *host_env) ? host_env : "127.0.0.1";

    int srv = socket(AF_INET, SOCK_STREAM, 0);
    if (srv < 0) {
        fprintf(stderr, "Failed to create listen socket: %s\n", strerror(errno));
        return 1;
    }
    int one = 1;
    setsockopt(srv, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));

    struct sockaddr_in sin;
    memset(&sin, 0, sizeof(sin));
    sin.sin_family = AF_INET;
    sin.sin_port = htons((uint16_t)req_port);
    if (inet_pton(AF_INET, bind_host, &sin.sin_addr) != 1) {
        sin.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    }
    if (bind(srv, (struct sockaddr *)&sin, sizeof(sin)) != 0) {
        if (errno == EADDRINUSE && req_port != 0) {
            printf("Port %d is in use; choosing an available port...\n", req_port);
            sin.sin_port = 0;
            if (bind(srv, (struct sockaddr *)&sin, sizeof(sin)) != 0) {
                fprintf(stderr, "Failed to bind socket: %s\n", strerror(errno));
                close(srv);
                return 1;
            }
        } else {
            fprintf(stderr, "Failed to bind %s:%d: %s\n", bind_host, req_port, strerror(errno));
            close(srv);
            return 1;
        }
    }
    if (listen(srv, 64) != 0) {
        fprintf(stderr, "listen() failed: %s\n", strerror(errno));
        close(srv);
        return 1;
    }

    struct sockaddr_in bound; socklen_t blen = sizeof(bound);
    uint16_t actual_port = (uint16_t)req_port;
    if (getsockname(srv, (struct sockaddr *)&bound, &blen) == 0) {
        actual_port = ntohs(bound.sin_port);
    }
    const char *display_host = (strcmp(bind_host, "0.0.0.0") == 0) ? "127.0.0.1" : bind_host;

    printf("\n");
    printf("============================================================\n");
    printf("  TrackMania Nations Forever — Online Gameplay Relay (APE)\n");
    printf("============================================================\n\n");
    printf("  Paste this Relay URL into \"Set up online gameplay\":\n\n");
    printf("    http://%s:%u\n\n", display_host, actual_port);
    printf("  Keep this window open while playing online.\n");
    printf("  Press Ctrl+C to stop.\n");
    printf("============================================================\n\n");
    fflush(stdout);

    while (true) {
        struct sockaddr_in peer; socklen_t plen = sizeof(peer);
        int cfd = accept(srv, (struct sockaddr *)&peer, &plen);
        if (cfd < 0) {
            if (errno == EINTR) continue;
            continue;
        }
        if (!spawn_detached_thread(client_thread, (void *)(intptr_t)cfd)) {
            close(cfd);
        }
    }
    close(srv);
    return 0;
}
