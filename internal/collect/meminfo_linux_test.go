//go:build linux

package collect

import "testing"

const gib = int64(1) << 30

// The Z13 on 2026-12-07 with Halogen (62 GiB of weights mapped from its checkpoint file) and a
// llama.cpp container beside it: MemAvailable said 65 GiB, but nearly all of the cache was mapped.
var z13Meminfo = map[string]int64{
	"MemTotal":     125636 << 20,
	"MemFree":      2287 << 20,
	"MemAvailable": 67326 << 20,
	"Buffers":      100 << 20,
	"Cached":       66970 << 20,
	"Shmem":        1765 << 20,
	"Mapped":       65280 << 20,
	"SReclaimable": 920 << 20,
}

func TestMemUsedDiscreteIsTotalMinusAvailable(t *testing.T) {
	got, ok := memUsed(z13Meminfo, false)
	if !ok || got != (125636-67326)<<20 {
		t.Fatalf("memUsed(discrete) = %d, %v; want MemTotal - MemAvailable", got, ok)
	}
}

func TestMemUsedUnifiedCountsMappedCache(t *testing.T) {
	got, ok := memUsed(z13Meminfo, true)
	// Unmapped cache is 0 here (Cached - Shmem - Mapped < 0), so used = total - free - Buffers - SReclaimable.
	want := int64(125636-2287-100-920) << 20
	if !ok || got != want {
		t.Fatalf("memUsed(unified) = %.1f GiB, %v; want %.1f GiB", float64(got)/float64(gib), ok, float64(want)/float64(gib))
	}
}

func TestMemUsedUnifiedNeverBelowAvailable(t *testing.T) {
	// A machine whose cache is all unmapped: the unified figure must not undercut total - available.
	m := map[string]int64{"MemTotal": 64 * gib, "MemFree": 10 * gib, "MemAvailable": 40 * gib,
		"Cached": 40 * gib, "Shmem": 0, "Mapped": 0, "Buffers": 0, "SReclaimable": 0}
	if got, _ := memUsed(m, true); got != 24*gib {
		t.Fatalf("memUsed = %d GiB, want 24 GiB (total - available)", got/gib)
	}
}

func TestMemUsedUnifiedWithoutMappedFallsBack(t *testing.T) {
	m := map[string]int64{"MemTotal": 64 * gib, "MemAvailable": 40 * gib}
	if got, ok := memUsed(m, true); !ok || got != 24*gib {
		t.Fatalf("memUsed = %d GiB, %v; want 24 GiB", got/gib, ok)
	}
	if _, ok := memUsed(map[string]int64{"MemTotal": 64 * gib}, true); ok {
		t.Fatal("memUsed without MemAvailable should report nothing")
	}
}
