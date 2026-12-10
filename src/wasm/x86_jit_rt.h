#ifndef X86_JIT_RT_H
#define X86_JIT_RT_H

#include "x86_core.h"
#include "x86_mem.h"

/* =========================================================================
 * Clean-room Dynamic x86-32 -> WebAssembly JIT Runtime Dispatch Table
 *
 * Uses WebAssembly's growable __indirect_function_table so JIT-compiled
 * WASM modules generated client-side from guest memory are invoked via
 * direct WASM-to-WASM call_indirect with zero JS crossing overhead.
 * ========================================================================= */

typedef void (*JitFn)(CpuState * __restrict c, uint64_t stop_insn, int depth);

#define JIT_HT_BITS   15u
#define JIT_HT_SIZE   (1u << JIT_HT_BITS) /* 32768 slots */
#define JIT_HT_MASK   (JIT_HT_SIZE - 1u)
#define JIT_BLACKLIST 0xFFFFFFFFu

#define HOT_TBL_SIZE  4096u
#define HOT_TBL_MASK  (HOT_TBL_SIZE - 1u)
#define HOT_THRESHOLD 128u
#define HOT_Q_SIZE    1024u
#define HOT_Q_MASK    (HOT_Q_SIZE - 1u)

static uint32_t g_jit_keys[JIT_HT_SIZE];
static uint32_t g_jit_slots[JIT_HT_SIZE];

static uint32_t g_hot_eips[HOT_TBL_SIZE];
static uint16_t g_hot_hits[HOT_TBL_SIZE];

static uint32_t g_hot_queue[HOT_Q_SIZE];
static uint32_t g_hot_qhead = 0u;
static uint32_t g_hot_qtail = 0u;

static inline uint32_t jit_hash(uint32_t eip) {
    return (eip * 2654435761u) >> (32u - JIT_HT_BITS);
}

static inline uint32_t jit_lookup(uint32_t eip) {
    uint32_t idx = jit_hash(eip);
    for (uint32_t probe = 0u; probe < 8u; probe++) {
        uint32_t pos = (idx + probe) & JIT_HT_MASK;
        uint32_t k = g_jit_keys[pos];
        if (k == eip) return g_jit_slots[pos];
        if (k == 0u) return 0u;
    }
    return 0u;
}

static inline void jit_note_hot(uint32_t eip) {
    uint32_t h = ((eip * 2654435761u) >> 20u) & HOT_TBL_MASK;
    if (g_hot_eips[h] != eip) {
        g_hot_eips[h] = eip;
        g_hot_hits[h] = 1u;
        return;
    }
    uint16_t hits = g_hot_hits[h];
    if (hits < HOT_THRESHOLD) {
        hits++;
        g_hot_hits[h] = hits;
        if (hits == HOT_THRESHOLD) {
            uint32_t next = (g_hot_qtail + 1u) & HOT_Q_MASK;
            if (next != g_hot_qhead) {
                g_hot_queue[g_hot_qtail] = eip;
                g_hot_qtail = next;
            }
        }
    }
}

__attribute__((export_name("x86_jit_register")))
int x86_jit_register(uint32_t eip, uint32_t slot) {
    if (eip == 0u || slot == 0u) return 0;
    uint32_t idx = jit_hash(eip);
    for (uint32_t probe = 0u; probe < 8u; probe++) {
        uint32_t pos = (idx + probe) & JIT_HT_MASK;
        uint32_t k = g_jit_keys[pos];
        if (k == 0u || k == eip) {
            g_jit_keys[pos] = eip;
            g_jit_slots[pos] = slot;
            return 1;
        }
    }
    return 0;
}

__attribute__((export_name("x86_jit_blacklist")))
int x86_jit_blacklist(uint32_t eip) {
    return x86_jit_register(eip, JIT_BLACKLIST);
}

__attribute__((export_name("x86_jit_pop_hot")))
uint32_t x86_jit_pop_hot(void) {
    if (g_hot_qhead == g_hot_qtail) return 0u;
    uint32_t eip = g_hot_queue[g_hot_qhead];
    g_hot_qhead = (g_hot_qhead + 1u) & HOT_Q_MASK;
    return eip;
}

__attribute__((export_name("x86_jit_clear")))
void x86_jit_clear(void) {
    for (uint32_t i = 0u; i < JIT_HT_SIZE; i++) {
        g_jit_keys[i] = 0u;
        g_jit_slots[i] = 0u;
    }
    for (uint32_t i = 0u; i < HOT_TBL_SIZE; i++) {
        g_hot_eips[i] = 0u;
        g_hot_hits[i] = 0u;
    }
    g_hot_qhead = 0u;
    g_hot_qtail = 0u;
}

/* Forward declarations implemented in x86_core.c */
void x86_exec_until(CpuState *c, uint32_t stop_eip, uint64_t stop_insn, int depth);
void x86_exec_hle(CpuState *c, uint8_t id);
void x86_step_one(CpuState *c);

/* Anchor dummy function of signature JitFn so wasm-ld emits the exact
 * call_indirect type signature in the module and keeps __indirect_function_table live. */
static void jit_dummy_anchor(CpuState * __restrict c, uint64_t stop_insn, int depth) {
    (void)c; (void)stop_insn; (void)depth;
}
static volatile JitFn g_jit_anchor = jit_dummy_anchor;

__attribute__((export_name("x86_jit_call")))
void x86_jit_call(CpuState *c, uint32_t target_eip, uint32_t ret_eip, uint64_t stop_insn, int depth) {
    c->eip = target_eip;
    if (depth < 32 && target_eip >= 0x00401000u && target_eip < THUNK_BASE_ADDR) {
        uint32_t slot = jit_lookup(target_eip);
        if (slot != 0u && slot != JIT_BLACKLIST) {
            ((JitFn)(uintptr_t)slot)(c, stop_insn, depth + 1);
            if (c->eip == ret_eip || c->stop_reason != STOP_LIMIT || c->insn_count >= stop_insn) {
                return;
            }
            x86_exec_until(c, ret_eip, stop_insn, depth + 1);
            return;
        }
        if (slot == 0u) jit_note_hot(target_eip);
    }
    x86_exec_until(c, ret_eip, stop_insn, depth + 1);
}

/* Fast single-entry dispatch for interpreter -> JIT transition */
static inline int jit_try_exec_d(CpuState *c, uint64_t stop_insn, int depth) {
    uint32_t eip = c->eip;
    if (eip < 0x00401000u || eip >= THUNK_BASE_ADDR) return 0;
    uint32_t slot = jit_lookup(eip);
    if (slot == 0u) {
        jit_note_hot(eip);
        return 0;
    }
    if (slot == JIT_BLACKLIST) return 0;
    ((JitFn)(uintptr_t)slot)(c, stop_insn, depth);
    return 1;
}

#endif
