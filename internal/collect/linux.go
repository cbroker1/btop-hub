//go:build linux

package collect

import (
	"bufio"
	"bytes"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"

	"btophub/internal/proto"
)

// linux reads /proc and /sys, plus NVML for NVIDIA GPUs. Every source is a file read or a
// library call; nothing spawns a process.
type linux struct {
	timer   Timer
	buf     []byte
	threads int

	prevT   time.Time
	prevCPU []cpuTimes

	tempPath, tempSrc string
	tempCrit          string  // coretemp's tempN_crit beside tempPath (Intel's own Tjmax), or ""
	cpuLimit          float64 // °C at which heat limits the CPU (its Tjmax), 0 if unknown
	cpuThrottle       string  // Info.CPUThrottle
	cpuFromAPU        bool    // CPUHot comes from the APU's firmware counters (collectGPU), not cpuLimit
	freqPaths         []string

	diskDevs    []string
	diskDevsAt  time.Time
	prevRd      uint64
	prevWr      uint64
	havePrevDsk bool
	prevDev     map[string][2]uint64 // per disk: bytes read, written
	diskSpaceAt time.Time
	diskUsed    int64
	diskTotal   int64

	netIfs     []string
	netInfo    proto.NetInfo
	netAt      time.Time
	prevRx     uint64
	prevTx     uint64
	havePrevNt bool

	links     []usb4Port // see links_linux.go
	linkInfo  []proto.LinkInfo
	linksAt   time.Time
	prevLinks []linkCounters

	nv     *Nvidia
	nvN    int // NVIDIA GPUs at start; AMD samples follow them
	amd    []amdGPU
	gpuSrc string

	batDir string

	info    proto.Info
	infoAt  time.Time
	sources map[string]string
	notes   []string
}

type cpuTimes struct{ busy, total uint64 }

type amdGPU struct {
	dir  string // /sys/class/drm/cardN/device
	info proto.GPUInfo
	// gtt: integrated, so memory is VRAM (the firmware carve-out) plus GTT (system RAM the GPU maps).
	gtt bool
	// hwmon inputs, found once; "" when the driver does not offer one.
	temp  string // temp1_input, millidegrees (edge)
	power string // power1_input or power1_average, microwatts (PPT on an APU)
	clock string // freq1_input, Hz (sclk)
	// Memory clock: hwmon freq2_input (mclk, Hz) on a discrete card, or on an APU the time-filtered
	// UCLK in its gpu_metrics table (uclkOff > 0), since an APU's hwmon has no mclk and its
	// pp_dpm_mclk marks no current level.
	memClock string
	uclkOff  int
	// fan: fanN_input (rpm) of a firmware hwmon fan labelled gpu_fan, for an integrated GPU, whose
	// own hwmon has no fan (the Z13's ASUS firmware, hwmon "asus", reports cpu_fan and gpu_fan).
	fan string
	// thm: the gpu_metrics table keeps thermal throttle counters (amdV3Thm), so Hot, and on an APU
	// the CPU's flag, come from them growing since the previous sample (prevThm, once haveThm).
	thm     bool
	prevThm amdThm
	haveThm bool
}

// describe says which sysfs files feed this GPU, for --probe.
func (a amdGPU) describe() string {
	parts := []string{"amdgpu sysfs " + a.dir, "load gpu_busy_percent"}
	if a.gtt {
		parts = append(parts, "memory VRAM+GTT (integrated: mem_info_vram_* + mem_info_gtt_*)")
	} else {
		parts = append(parts, "memory mem_info_vram_used")
	}
	memClock := a.memClock
	if a.uclkOff > 0 {
		memClock = filepath.Join(a.dir, "gpu_metrics") + " (average_uclk_frequency)"
	}
	for _, f := range [][2]string{{"temp", a.temp}, {"power", a.power}, {"clock", a.clock}, {"memory clock", memClock}, {"fan", a.fan}} {
		if f[1] == "" {
			parts = append(parts, f[0]+" none")
			continue
		}
		s := f[0] + " " + filepath.Base(filepath.Dir(f[1])) + "/" + filepath.Base(f[1])
		if f[0] == "memory clock" && a.uclkOff > 0 {
			s = f[0] + " gpu_metrics average_uclk_frequency"
		}
		if f[0] == "fan" {
			s += " (" + readTrim(filepath.Join(filepath.Dir(f[1]), "name")) + " gpu_fan, rpm)"
		}
		if f[0] == "power" && a.info.Integrated {
			s += " (PPT: the whole package, CPU + GPU)"
		}
		parts = append(parts, s)
	}
	return strings.Join(parts, ", ")
}

// New returns the Linux collector.
func New() (Collector, error) {
	c := &linux{buf: make([]byte, 0, 64<<10), sources: map[string]string{}}
	c.sources["cpu"] = "/proc/stat (per logical processor jiffies)"
	c.sources["mem"] = "/proc/meminfo (used = MemTotal - MemAvailable, and with a shared-memory GPU at least MemTotal - MemFree - unmapped cache - Buffers - SReclaimable; cached = Cached, free = MemFree)"
	c.sources["swap"] = "/proc/meminfo (SwapTotal, SwapFree)"
	c.sources["disk_io"] = "/proc/diskstats (whole physical disks)"
	c.sources["disk_space"] = "statfs(/)"
	c.sources["uptime"] = "/proc/uptime"
	c.sources["commit"] = "none: Linux overcommits; not shown"
	c.findTemp()
	c.findCPULimit()
	c.findFreq()
	c.findBattery()
	c.findGPUs()
	c.findAPULimits()
	c.refreshDisks(time.Now())
	c.refreshNet(time.Now())
	c.refreshLinks(time.Now())
	c.refreshInfo(time.Now())
	return c, nil
}

func (c *linux) read(path string) []byte {
	f, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer f.Close()
	c.buf = c.buf[:0]
	for {
		if len(c.buf) == cap(c.buf) {
			c.buf = append(c.buf, 0)[:len(c.buf)]
		}
		n, err := f.Read(c.buf[len(c.buf):cap(c.buf)])
		c.buf = c.buf[:len(c.buf)+n]
		if err != nil {
			break
		}
	}
	return c.buf
}

func readTrim(path string) string {
	b, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

func readUint(path string) (uint64, bool) {
	s := readTrim(path)
	if s == "" {
		return 0, false
	}
	v, err := strconv.ParseUint(s, 10, 64)
	return v, err == nil
}

// ---- discovery -------------------------------------------------------------

// findTemp looks for the CPU package sensor: k10temp Tctl (AMD), coretemp Package (Intel).
func (c *linux) findTemp() {
	want := map[string][]string{
		"k10temp":  {"Tctl", "Tdie"},
		"zenpower": {"Tdie", "Tctl"},
		"coretemp": {"Package id 0"},
	}
	hw, _ := filepath.Glob("/sys/class/hwmon/hwmon*")
	for _, dir := range hw {
		name := readTrim(filepath.Join(dir, "name"))
		labels, ok := want[name]
		if !ok {
			continue
		}
		inputs, _ := filepath.Glob(filepath.Join(dir, "temp*_input"))
		sort.Strings(inputs)
		for _, lbl := range labels {
			for _, in := range inputs {
				if readTrim(strings.TrimSuffix(in, "_input")+"_label") == lbl {
					c.tempPath = in
					c.tempSrc = fmt.Sprintf("%s %s (%s)", name, lbl, in)
					c.sources["cpu_temp"] = c.tempSrc
					if crit := strings.TrimSuffix(in, "_input") + "_crit"; name == "coretemp" && exists(crit) {
						c.tempCrit = crit
					}
					return
				}
			}
		}
	}
	c.sources["cpu_temp"] = "none: no k10temp/zenpower/coretemp sensor in /sys/class/hwmon"
}

// findCPULimit finds the temperature at which heat limits the CPU: Intel's own Tjmax from
// coretemp, or an AMD model's published Tjmax (cpuTjMax). See thermal.go.
func (c *linux) findCPULimit() {
	if c.tempPath == "" {
		c.sources["cpu_throttle"] = "none: no CPU temperature"
		return
	}
	if c.tempCrit != "" {
		if v, ok := readUint(c.tempCrit); ok && v >= 50_000 && v <= 130_000 {
			c.cpuLimit = float64(v) / 1000
			c.cpuThrottle = cpuThrottleDesc(c.cpuLimit, "coretemp "+filepath.Base(c.tempCrit))
		}
	}
	if c.cpuLimit == 0 {
		model, _ := cpuModel()
		limit, from, ok := cpuTjMax(model)
		if !ok {
			c.sources["cpu_throttle"] = fmt.Sprintf("none: no Tjmax known for %q, so the CPU is never flagged", model)
			return
		}
		c.cpuLimit, c.cpuThrottle = limit, cpuThrottleDesc(limit, from)
	}
	c.sources["cpu_throttle"] = c.cpuThrottle
}

// findAPULimits sets how an integrated AMD GPU, and the CPU on the same die, are judged. Where the
// firmware keeps thermal throttle counters (gpu_metrics v3.0: Strix Halo, the Z13) they say so
// directly; otherwise both are judged against the CPU's Tjmax, which covers the one die.
func (c *linux) findAPULimits() {
	for i := range c.amd {
		a := &c.amd[i]
		if !a.info.Integrated {
			continue
		}
		if b, err := os.ReadFile(filepath.Join(a.dir, "gpu_metrics")); err == nil {
			if _, ok := amdV3Thm(b); ok {
				a.thm = true
				a.info.TempLimit = c.cpuLimit
				a.info.Throttle = amdThmGPUDesc
				c.sources[fmt.Sprintf("gpu%d_throttle", i)] = a.info.Throttle
				if c.tempPath != "" && !c.cpuFromAPU {
					c.cpuFromAPU = true
					c.cpuThrottle = amdThmCPUDesc
					c.sources["cpu_throttle"] = c.cpuThrottle
				}
				continue
			}
		}
		if c.cpuLimit > 0 && a.temp != "" {
			a.info.TempLimit = c.cpuLimit
			a.info.Throttle = cpuThrottleDesc(c.cpuLimit, "shared with the CPU on one die")
			c.sources[fmt.Sprintf("gpu%d_throttle", i)] = a.info.Throttle
		}
	}
}

// gpu_metrics v3.0 (struct gpu_metrics_v3_0) ends with the firmware's throttle residency
// counters, uint32 each from this offset: PROCHOT, SPL, FPPT, SPPT (power limits), then THM_CORE,
// THM_GFX and THM_SOC, the time the CPU cores, the GPU and the SoC have spent held back by heat.
// They only ever grow. Checked on the Z13 on 2026-11-14: a 264-byte table whose
// current_core_maxfreq and current_gfx_maxfreq just before (5150 and 2900 MHz) are the chip's
// boost limits, and counters in the millions (SPPT) and thousands (THM_CORE) that hold still at idle.
const amdV3ThmOff = 228

const (
	amdThmGPUDesc = "firmware thermal throttle counters THM_GFX and THM_SOC growing (gpu_metrics v3.0)"
	amdThmCPUDesc = "firmware thermal throttle counter THM_CORE growing (gpu_metrics v3.0)"
)

// amdThm is one reading of the thermal throttle counters. PROCHOT is left out: laptops also
// assert it for power (on battery, a weak adapter), which is not the chip's heat.
type amdThm struct{ core, gfx, soc uint32 }

// amdV3Thm reads the thermal throttle counters from a gpu_metrics v3.0 table.
func amdV3Thm(b []byte) (amdThm, bool) {
	if len(b) < amdV3ThmOff+28 || b[2] != 3 || b[3] != 0 {
		return amdThm{}, false
	}
	u32 := func(off int) uint32 {
		return uint32(b[off]) | uint32(b[off+1])<<8 | uint32(b[off+2])<<16 | uint32(b[off+3])<<24
	}
	return amdThm{core: u32(amdV3ThmOff + 16), gfx: u32(amdV3ThmOff + 20), soc: u32(amdV3ThmOff + 24)}, true
}

// grew reports a counter that went up; a reset or wrap (it went down) is not throttling.
func grew(prev, cur uint32) bool { return cur > prev }

func (c *linux) findFreq() {
	paths, _ := filepath.Glob("/sys/devices/system/cpu/cpu[0-9]*/cpufreq/scaling_cur_freq")
	c.freqPaths = paths
	if len(paths) > 0 {
		c.sources["cpu_freq"] = fmt.Sprintf("cpufreq scaling_cur_freq, mean of %d CPUs", len(paths))
	} else {
		c.sources["cpu_freq"] = "none: no cpufreq in /sys"
	}
}

func (c *linux) findBattery() {
	dirs, _ := filepath.Glob("/sys/class/power_supply/*")
	for _, d := range dirs {
		if readTrim(filepath.Join(d, "type")) == "Battery" && readTrim(filepath.Join(d, "present")) != "0" {
			c.batDir = d
			c.sources["battery"] = d
			return
		}
	}
	c.sources["battery"] = "none: no battery in /sys/class/power_supply"
}

// findGPUs lists NVIDIA GPUs (NVML) first, then discrete AMD GPUs (amdgpu sysfs). An integrated
// GPU is shown only when it is the only GPU: beside a discrete card it is just the display output.
func (c *linux) findGPUs() {
	nv, why := OpenNvidia()
	amd := findAMD()
	if nv != nil {
		c.nv = nv
		c.gpuSrc = why
		for i, g := range nv.Infos() {
			c.sources[fmt.Sprintf("gpu%d", i)] = fmt.Sprintf("%s (%s)", g.Name, why)
		}
		c.nvN = len(nv.Infos())
	} else {
		c.notes = append(c.notes, why)
	}
	discrete := c.nvN > 0
	for _, a := range amd {
		discrete = discrete || !a.info.Integrated
	}
	for _, a := range amd {
		if discrete && a.info.Integrated {
			c.notes = append(c.notes, fmt.Sprintf("hidden: %s at %s (integrated, beside a discrete GPU)", a.info.Name, a.dir))
			continue
		}
		c.sources[fmt.Sprintf("gpu%d", c.nvN+len(c.amd))] = a.describe()
		c.amd = append(c.amd, a)
	}
	if c.nvN == 0 && len(c.amd) == 0 {
		c.sources["gpu0"] = "none: no NVIDIA (NVML) or amdgpu device"
	}
}

// Files the AMD discovery reads besides its own sysfs folders, and the root of sysfs for the network;
// variables so tests can point them at fixtures.
var (
	amdgpuIDsPath  = "/usr/share/libdrm/amdgpu.ids" // libdrm's marketing names by PCI device and revision
	hwmonClassPath = "/sys/class/hwmon"             // for fans other drivers report on a GPU's behalf
	cpuinfoPath    = "/proc/cpuinfo"
	sysfsRoot      = "/sys" // for USB4 cables and what describeNetIf reads
)

func findAMD() []amdGPU { return findAMDIn("/sys/class/drm") }

// amdIsAPU reads the gpu_metrics table header: format_revision 1 is a discrete GPU's layout, 2 and
// 3 an APU's (the Z13's Radeon 8060S reports 3). known is false when there is no readable header.
func amdIsAPU(dev string) (apu, known bool) {
	f, err := os.Open(filepath.Join(dev, "gpu_metrics"))
	if err != nil {
		return false, false
	}
	defer f.Close()
	var h [4]byte // structure_size (2 bytes), format_revision, content_revision
	if _, err := io.ReadFull(f, h[:]); err != nil {
		return false, false
	}
	switch h[2] {
	case 1:
		return false, true
	case 2, 3:
		return true, true
	}
	return false, false
}

// gpu_metrics v3.0 (APUs such as Strix Halo, the Z13's Ryzen AI Max+ 395) keeps
// average_uclk_frequency, a uint16 in MHz, at this byte offset (kernel kgd_pp_interface.h,
// struct gpu_metrics_v3_0, natural alignment; checked on the Z13 on 2026-11-13: gfx clock read
// there matches hwmon freq1_input, and the socket power at 112 matches power1_input).
const amdV3UclkOff = 186

// amdUclkOffset returns where to read the memory clock in dev's gpu_metrics table, or 0 when its
// layout is not one we know.
func amdUclkOffset(dev string) int {
	b, err := os.ReadFile(filepath.Join(dev, "gpu_metrics"))
	if err != nil || len(b) < amdV3UclkOff+2 {
		return 0
	}
	if size := int(b[0]) | int(b[1])<<8; b[2] == 3 && b[3] == 0 && size >= amdV3UclkOff+2 {
		return amdV3UclkOff
	}
	return 0
}

// amdMetricU16 reads one uint16 from dev's gpu_metrics table; 0 and 0xFFFF (unsupported) are not values.
func amdMetricU16(dev string, off int) (uint16, bool) {
	b, err := os.ReadFile(filepath.Join(dev, "gpu_metrics"))
	if err != nil || len(b) < off+2 {
		return 0, false
	}
	v := uint16(b[off]) | uint16(b[off+1])<<8
	return v, v != 0 && v != 0xFFFF
}

// findLabeledFan returns the fanN_input whose fanN_label is label, from any hwmon device, or "".
func findLabeledFan(label string) string {
	labels, _ := filepath.Glob(filepath.Join(hwmonClassPath, "hwmon*", "fan*_label"))
	sort.Strings(labels)
	for _, l := range labels {
		if readTrim(l) == label {
			if in := strings.TrimSuffix(l, "_label") + "_input"; exists(in) {
				return in
			}
		}
	}
	return ""
}

// amdName names an amdgpu device. product_name comes from a board FRU EEPROM, which APUs lack, so
// fall back to libdrm's amdgpu.ids (device and revision), then to the "w/ Radeon ..." end of an
// APU's CPU name, then to a generic name ("AMD GPU" would clean down to just "GPU").
func amdName(dev string, apu bool) string {
	if n := readTrim(filepath.Join(dev, "product_name")); n != "" {
		return n
	}
	hex := func(file string) string {
		return strings.ToUpper(strings.TrimPrefix(readTrim(filepath.Join(dev, file)), "0x"))
	}
	if id, rev := hex("device"), hex("revision"); id != "" {
		if b, err := os.ReadFile(amdgpuIDsPath); err == nil {
			for _, line := range strings.Split(string(b), "\n") {
				f := strings.Split(line, ",")
				if len(f) >= 3 && strings.TrimSpace(f[0]) == id && strings.TrimSpace(f[1]) == rev {
					return strings.TrimSpace(strings.Join(f[2:], ","))
				}
			}
		}
	}
	if apu {
		if b, err := os.ReadFile(cpuinfoPath); err == nil {
			for _, line := range strings.Split(string(b), "\n") {
				if strings.HasPrefix(line, "model name") {
					if i := strings.Index(line, " w/ "); i >= 0 {
						return strings.TrimSpace(line[i+4:])
					}
					break
				}
			}
		}
	}
	return "Radeon Graphics"
}

// findAMDIn scans drm (normally /sys/class/drm) for amdgpu devices.
func findAMDIn(drm string) []amdGPU {
	var out []amdGPU
	cards, _ := filepath.Glob(filepath.Join(drm, "card[0-9]*"))
	for _, card := range cards {
		if strings.Contains(filepath.Base(card), "-") {
			continue // connectors like card1-DP-1
		}
		dev := filepath.Join(card, "device")
		drv, _ := os.Readlink(filepath.Join(dev, "driver"))
		if filepath.Base(drv) != "amdgpu" {
			continue
		}
		vram, vramOK := readUint(filepath.Join(dev, "mem_info_vram_total"))
		// An APU (integrated GPU) is told by its gpu_metrics layout; without one, by size: an APU's
		// carve-out is small, a discrete card's VRAM is not. It is only shown when no NVIDIA GPU exists.
		integrated, known := amdIsAPU(dev)
		if !known {
			integrated = vramOK && vram <= 4<<30
		}
		g := amdGPU{dir: dev}
		total := vram
		if integrated && vramOK {
			// The carve-out can be as small as 512 MiB (the Z13 at its BIOS minimum) while the GPU works
			// out of system RAM mapped through GTT, which is also where ROCm allocates on an APU, so VRAM
			// alone would read as a 512 MiB GPU. Count both, as Task Manager's "GPU memory" (dedicated +
			// shared) does.
			if gtt, ok := readUint(filepath.Join(dev, "mem_info_gtt_total")); ok {
				total += gtt
				g.gtt = true
			}
		}
		name := amdName(dev, integrated)
		if hw, _ := filepath.Glob(filepath.Join(dev, "hwmon", "hwmon*")); len(hw) > 0 {
			h := hw[0]
			if exists(filepath.Join(h, "temp1_input")) {
				g.temp = filepath.Join(h, "temp1_input")
			}
			for _, p := range []string{"power1_input", "power1_average"} {
				if exists(filepath.Join(h, p)) {
					g.power = filepath.Join(h, p)
					break
				}
			}
			if exists(filepath.Join(h, "freq1_input")) {
				g.clock = filepath.Join(h, "freq1_input")
			}
			if exists(filepath.Join(h, "freq2_input")) && readTrim(filepath.Join(h, "freq2_label")) == "mclk" {
				g.memClock = filepath.Join(h, "freq2_input")
			}
		}
		if g.memClock == "" {
			g.uclkOff = amdUclkOffset(dev)
		}
		if integrated {
			g.fan = findLabeledFan("gpu_fan")
		}
		g.info = proto.GPUInfo{Name: CleanGPUName(name), Vendor: "amd", MemTotal: int64(total), Integrated: integrated, Shared: g.gtt}
		if !vramOK {
			g.info.MemTotal = 0 // unknown, not zero
		}
		out = append(out, g)
	}
	// Discrete first (VRAM+GTT can make an APU look bigger than a real card), then by memory.
	sort.SliceStable(out, func(a, b int) bool {
		if out[a].info.Integrated != out[b].info.Integrated {
			return !out[a].info.Integrated
		}
		return out[a].info.MemTotal > out[b].info.MemTotal
	})
	return out
}

var virtualIfPrefixes = []string{"lo", "docker", "br-", "veth", "virbr", "vnet", "tailscale", "wg", "tun", "tap", "zt", "cni", "flannel", "kube", "lxc", "lxd", "podman", "vmnet", "vboxnet"}

func isVirtualIf(name string) bool {
	for _, p := range virtualIfPrefixes {
		if strings.HasPrefix(name, p) {
			return true
		}
	}
	_, err := os.Stat("/sys/class/net/" + name + "/device")
	return err != nil // no backing device: virtual
}

// defaultRouteIfs returns interfaces with an IPv4 default route, lowest metric first.
func defaultRouteIfs() []string {
	f, err := os.Open("/proc/net/route")
	if err != nil {
		return nil
	}
	defer f.Close()
	type r struct {
		name   string
		metric int
	}
	var rs []r
	sc := bufio.NewScanner(f)
	sc.Scan() // header
	for sc.Scan() {
		fs := strings.Fields(sc.Text())
		if len(fs) < 8 || fs[1] != "00000000" || fs[7] != "00000000" {
			continue
		}
		flags, _ := strconv.ParseUint(fs[3], 16, 32)
		if flags&1 == 0 { // RTF_UP
			continue
		}
		m, _ := strconv.Atoi(fs[6])
		rs = append(rs, r{fs[0], m})
	}
	sort.SliceStable(rs, func(a, b int) bool { return rs[a].metric < rs[b].metric })
	out := make([]string, 0, len(rs))
	for _, x := range rs {
		out = append(out, x.name)
	}
	return out
}

// refreshNet follows every physical interface with an IPv4 default route (ethernet and Wi-Fi
// both, when both are up), skipping loopback and virtual adapters. collectNet sums their
// counters, so traffic that leaves by the second adapter's address is counted too.
func (c *linux) refreshNet(now time.Time) {
	c.netAt = now
	cands := defaultRouteIfs()
	var picks []string
	for _, n := range cands {
		if !isVirtualIf(n) && !slices.Contains(picks, n) {
			picks = append(picks, n)
		}
	}
	kindOverride := ""
	if len(picks) == 0 && len(cands) > 0 {
		picks, kindOverride = cands[:1], "virtual"
	}
	if len(picks) == 0 {
		c.netIfs = nil
		c.netInfo = proto.NetInfo{}
		c.sources["net"] = "none: no IPv4 default route"
		return
	}
	if !slices.Equal(picks, c.netIfs) {
		c.havePrevNt = false
	}
	c.netIfs = picks
	ni := describeNetIf(picks[0], kindOverride) // the lowest-metric route gives the address
	if len(picks) > 1 {
		var names, kinds, descs []string
		var link int64
		for _, p := range picks {
			d := describeNetIf(p, "")
			names = append(names, p)
			if !slices.Contains(kinds, d.Kind) {
				kinds = append(kinds, d.Kind)
			}
			if d.Desc != "" && !slices.Contains(descs, d.Desc) {
				descs = append(descs, d.Desc)
			}
			if link >= 0 && d.LinkBps > 0 {
				link += d.LinkBps
			} else {
				link = -1 // a speed is unknown (Wi-Fi has none here): show none
			}
		}
		ni.Name = strings.Join(names, " + ")
		ni.Kind = strings.Join(kinds, " + ")
		ni.Desc = strings.Join(descs, " + ")
		ni.LinkBps = max(link, 0)
	}
	c.netInfo = ni
	c.sources["net"] = fmt.Sprintf("/sys/class/net/{%s}/statistics summed (IPv4 default routes, %s)", strings.Join(picks, ","), ni.Kind)
}

// describeNetIf reads one interface's kind, link speed, driver and first IPv4 address.
func describeNetIf(name, kind string) proto.NetInfo {
	ni := proto.NetInfo{Name: name, Kind: kind}
	base := filepath.Join(sysfsRoot, "class/net", name)
	if ni.Kind == "" {
		switch {
		case exists(base + "/wireless"), exists(base + "/phy80211"):
			ni.Kind = "wireless"
		case name == "lo":
			ni.Kind = "loopback"
		default:
			ni.Kind = "wired"
		}
	}
	if ni.Kind == "wired" {
		if s, ok := readUint(base + "/speed"); ok && s > 0 && s < 1e6 {
			ni.LinkBps = int64(s) * 1e6
		}
	}
	if drv, err := os.Readlink(base + "/device/driver"); err == nil {
		ni.Desc = filepath.Base(drv)
	}
	if ifc, err := net.InterfaceByName(name); err == nil {
		if addrs, err := ifc.Addrs(); err == nil {
			for _, a := range addrs {
				if ipn, ok := a.(*net.IPNet); ok && ipn.IP.To4() != nil {
					ni.Addr = ipn.IP.String()
					break
				}
			}
		}
	}
	return ni
}

func exists(p string) bool { _, err := os.Stat(p); return err == nil }

// refreshDisks lists whole physical disks (they have a backing device; partitions,
// loop, device-mapper and md arrays are skipped so nothing is counted twice).
func (c *linux) refreshDisks(now time.Time) {
	c.diskDevsAt = now
	ents, _ := os.ReadDir("/sys/block")
	var devs []string
	for _, e := range ents {
		n := e.Name()
		if strings.HasPrefix(n, "loop") || strings.HasPrefix(n, "ram") || strings.HasPrefix(n, "zram") ||
			strings.HasPrefix(n, "dm-") || strings.HasPrefix(n, "md") || strings.HasPrefix(n, "sr") || strings.HasPrefix(n, "nbd") {
			continue
		}
		if exists("/sys/block/" + n + "/device") {
			devs = append(devs, n)
		}
	}
	c.diskDevs = devs
}

func (c *linux) refreshInfo(now time.Time) {
	c.infoAt = now
	info := proto.Info{OS: "linux", SwapLabel: "Swap"}
	if pn := osRelease(); pn != "" {
		info.OSName = pn
	}
	info.Hostname, _ = os.Hostname()
	info.CPUModel, info.Cores = cpuModel()
	info.Threads = c.threads
	if info.Threads == 0 {
		info.Threads = runtime.NumCPU()
	}
	info.HasTemp = c.tempPath != ""
	info.CPUThrottle, info.CPUTempLimit = c.cpuThrottle, c.cpuLimit
	info.Battery = c.batDir != ""
	if b := c.read("/proc/meminfo"); b != nil {
		m := parseMeminfo(b)
		info.MemTotal = m["MemTotal"]
	}
	if c.nv != nil {
		info.GPUs = c.nv.Infos()
	}
	for _, a := range c.amd {
		info.GPUs = append(info.GPUs, a.info)
	}
	info.Net = c.netInfo
	info.Links = c.linkInfo
	info.Disk = rootDiskInfo()
	info.Disks = allDisks(c.diskDevs)
	if up, ok := c.uptime(); ok {
		info.BootTime = now.Add(-time.Duration(up * float64(time.Second))).UnixMilli()
	}
	c.info = info
}

func osRelease() string {
	b, err := os.ReadFile("/etc/os-release")
	if err != nil {
		return ""
	}
	for _, l := range strings.Split(string(b), "\n") {
		if v, ok := strings.CutPrefix(l, "PRETTY_NAME="); ok {
			return strings.Trim(v, `"`)
		}
	}
	return ""
}

func cpuModel() (string, int) {
	b, err := os.ReadFile("/proc/cpuinfo")
	if err != nil {
		return "", 0
	}
	model := ""
	cores := map[string]bool{}
	phys := ""
	for _, l := range strings.Split(string(b), "\n") {
		k, v, ok := strings.Cut(l, ":")
		if !ok {
			continue
		}
		k, v = strings.TrimSpace(k), strings.TrimSpace(v)
		switch k {
		case "model name":
			if model == "" {
				model = v
			}
		case "physical id":
			phys = v
		case "core id":
			cores[phys+"/"+v] = true
		}
	}
	return CleanCPUName(model), len(cores)
}

// rootDisk finds the whole disk holding / by following /dev/... -> /sys/block, and the sysfs link
// it came through.
func rootDisk() (disk, link string) {
	b, err := os.ReadFile("/proc/self/mountinfo")
	if err != nil {
		return "", ""
	}
	var majmin string
	for _, l := range strings.Split(string(b), "\n") {
		f := strings.Fields(l)
		if len(f) > 4 && f[4] == "/" {
			majmin = f[2]
		}
	}
	if majmin == "" {
		return "", ""
	}
	link, err = os.Readlink("/sys/dev/block/" + majmin)
	if err != nil {
		return "", ""
	}
	// .../nvme/nvme2/nvme2n1/nvme2n1p2 -> nvme2n1 ; .../block/sda/sda1 -> sda:
	// the disk is the path component that is a whole device in /sys/block.
	for _, p := range strings.Split(link, "/") {
		if p != "" && p != "." && p != ".." && exists("/sys/block/"+p) {
			return p, link
		}
	}
	return "", link
}

func diskBus(disk, link string) string {
	switch {
	case strings.HasPrefix(disk, "nvme"):
		return "NVMe"
	case strings.HasPrefix(disk, "sd"):
		if strings.Contains(link, "/usb") {
			return "USB"
		}
		return "SATA"
	case strings.HasPrefix(disk, "mmcblk"):
		return "eMMC"
	}
	return ""
}

// rootDiskInfo names the disk holding /.
func rootDiskInfo() proto.DiskInfo {
	di := proto.DiskInfo{Label: "root"}
	disk, link := rootDisk()
	if disk == "" {
		return di
	}
	di.Model = readTrim("/sys/block/" + disk + "/device/model")
	di.Bus = diskBus(disk, link)
	return di
}

// diskMount is the main mount point of a whole disk or its partitions: "/" if it holds the root
// filesystem, else the shortest mount point outside /boot (subvolumes and bind mounts sit deeper).
func diskMount(disk string, mountinfo []byte) string {
	devs := map[string]bool{readTrim("/sys/block/" + disk + "/dev"): true}
	if ents, err := os.ReadDir("/sys/block/" + disk); err == nil {
		for _, e := range ents {
			if strings.HasPrefix(e.Name(), disk) {
				devs[readTrim("/sys/block/"+disk+"/"+e.Name()+"/dev")] = true
			}
		}
	}
	best := ""
	for _, l := range strings.Split(string(mountinfo), "\n") {
		f := strings.Fields(l)
		if len(f) < 5 || !devs[f[2]] {
			continue
		}
		mp := f[4]
		if mp == "/" {
			return mp
		}
		if strings.HasPrefix(mp, "/boot") {
			continue
		}
		if best == "" || len(mp) < len(best) {
			best = mp
		}
	}
	return best
}

// allDisks lists the physical disks (those refreshDisks counts), the system disk first.
func allDisks(devs []string) []proto.DiskInfo {
	root, _ := rootDisk()
	mounts, _ := os.ReadFile("/proc/self/mountinfo")
	var out []proto.DiskInfo
	for _, d := range devs {
		dir := "/sys/block/" + d
		link, _ := os.Readlink(dir)
		di := proto.DiskInfo{Dev: d, Model: readTrim(dir + "/device/model"), Bus: diskBus(d, link), System: d == root}
		if v, ok := readUint(dir + "/size"); ok {
			di.Size = int64(v) * 512
		}
		parts, holders := 0, 0
		if ents, err := os.ReadDir(dir); err == nil {
			for _, e := range ents {
				if strings.HasPrefix(e.Name(), d) {
					parts++
				}
			}
		}
		if ents, err := os.ReadDir(dir + "/holders"); err == nil {
			holders = len(ents)
		}
		mm := " " + readTrim(dir+"/dev") + " "
		di.Blank = parts == 0 && holders == 0 && !bytes.Contains(mounts, []byte(mm))
		if di.Mount = diskMount(d, mounts); di.Mount != "" {
			var st syscall.Statfs_t
			if err := syscall.Statfs(di.Mount, &st); err == nil {
				bs := int64(st.Bsize)
				di.FSSize = int64(st.Blocks) * bs
				di.Used = (int64(st.Blocks) - int64(st.Bavail)) * bs
			}
		}
		out = append(out, di)
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].System && !out[j].System })
	return out
}

// ---- Collector -------------------------------------------------------------

func (c *linux) Info() proto.Info {
	now := time.Now()
	if now.Sub(c.netAt) >= 10*time.Second {
		c.refreshNet(now)
	}
	if now.Sub(c.linksAt) >= 10*time.Second {
		c.refreshLinks(now)
	}
	if now.Sub(c.infoAt) >= 10*time.Second || c.info.Net != c.netInfo || !slices.Equal(c.info.Links, c.linkInfo) {
		c.refreshInfo(now)
	}
	return c.info
}

func (c *linux) Report() Report {
	src := make(map[string]string, len(c.sources))
	for k, v := range c.sources {
		src[k] = v
	}
	return Report{Sources: src, Timings: c.timer.Snapshot(), Notes: append(append([]string(nil), c.notes...), c.timer.Panics()...)}
}

func (c *linux) Close() {
	if c.nv != nil {
		c.nv.Close()
	}
}

func (c *linux) Collect(now time.Time) proto.Sample {
	s := proto.Sample{T: now.UnixMilli()}
	dt := now.Sub(c.prevT)
	if c.prevT.IsZero() {
		dt = 0
	}
	c.prevT = now

	c.timer.Measure("cpu", func() { c.collectCPU(&s) })
	c.timer.Measure("cpu_temp_freq", func() { c.collectTempFreq(&s) })
	c.timer.Measure("mem", func() { c.collectMem(&s) })
	c.timer.Measure("disk", func() { c.collectDisk(&s, now, dt) })
	c.timer.Measure("net", func() { c.collectNet(&s, now, dt) })
	c.timer.Measure("links", func() { c.collectLinks(&s, now, dt) })
	c.timer.Measure("gpu", func() { c.collectGPU(&s) })
	c.timer.Measure("misc", func() { c.collectMisc(&s) })
	return s
}

func (c *linux) collectCPU(s *proto.Sample) {
	b := c.read("/proc/stat")
	if b == nil {
		return
	}
	var cur []cpuTimes
	for len(b) > 0 {
		line := b
		if i := bytes.IndexByte(b, '\n'); i >= 0 {
			line, b = b[:i], b[i+1:]
		} else {
			b = nil
		}
		if len(line) < 4 || !bytes.HasPrefix(line, []byte("cpu")) || line[3] < '0' || line[3] > '9' {
			continue
		}
		var v [10]uint64
		f := 0
		for _, fld := range bytes.Fields(line)[1:] {
			if f == len(v) {
				break
			}
			v[f], _ = strconv.ParseUint(string(fld), 10, 64)
			f++
		}
		// user nice system idle iowait irq softirq steal (guest is already in user)
		idle := v[3] + v[4]
		busy := v[0] + v[1] + v[2] + v[5] + v[6] + v[7]
		cur = append(cur, cpuTimes{busy: busy, total: busy + idle})
	}
	c.threads = len(cur)
	if len(c.prevCPU) == len(cur) {
		s.CPU = make([]uint16, len(cur))
		for i := range cur {
			db := cur[i].busy - c.prevCPU[i].busy
			dtot := cur[i].total - c.prevCPU[i].total
			if dtot > 0 && cur[i].busy >= c.prevCPU[i].busy {
				s.CPU[i] = proto.PerMille(float64(db) / float64(dtot))
			}
		}
	}
	c.prevCPU = cur
	if la := strings.Fields(readTrim("/proc/loadavg")); len(la) >= 3 {
		for _, x := range la[:3] {
			v, _ := strconv.ParseFloat(x, 64)
			s.Load = append(s.Load, v)
		}
	}
}

func (c *linux) collectTempFreq(s *proto.Sample) {
	if c.tempPath != "" {
		if v, ok := readUint(c.tempPath); ok {
			s.CPUTemp = proto.F64(float64(v) / 1000)
			if !c.cpuFromAPU {
				s.CPUHot = atLimit(*s.CPUTemp, c.cpuLimit)
			}
		}
	}
	if len(c.freqPaths) > 0 {
		var sum, n uint64
		for _, p := range c.freqPaths {
			if v, ok := readUint(p); ok {
				sum += v
				n++
			}
		}
		if n > 0 {
			s.CPUFreq = proto.F64(float64(sum) / float64(n) / 1000) // kHz -> MHz
		}
	}
}

func parseMeminfo(b []byte) map[string]int64 {
	m := make(map[string]int64, 16)
	for len(b) > 0 {
		line := b
		if i := bytes.IndexByte(b, '\n'); i >= 0 {
			line, b = b[:i], b[i+1:]
		} else {
			b = nil
		}
		k, rest, ok := bytes.Cut(line, []byte(":"))
		if !ok {
			continue
		}
		f := bytes.Fields(rest)
		if len(f) == 0 {
			continue
		}
		v, err := strconv.ParseInt(string(f[0]), 10, 64)
		if err != nil {
			continue
		}
		if len(f) > 1 && string(f[1]) == "kB" {
			v *= 1024
		}
		m[string(k)] = v
	}
	return m
}

// unifiedMem: the primary GPU works out of system memory (an AMD APU, GPUInfo.Shared), so the
// page shows one memory pool for CPU and GPU.
func (c *linux) unifiedMem() bool {
	return c.nv == nil && len(c.amd) > 0 && c.amd[0].gtt
}

// memUsed is memory in use from /proc/meminfo: MemTotal - MemAvailable. On a unified-memory
// machine it also counts file pages some process has mapped (Mapped). MemAvailable treats those
// as reclaimable cache, but there the GPU may be reading them in place: a model server that maps
// its weights file (Halogen on the Z13 keeps ~62 GiB of weights that way) shows up only as
// "cached", and evicting those pages stalls the GPU instead of freeing anything. So unified
// counts as reclaimable only the cache no process maps (Cached - Shmem - Mapped), Buffers and
// SReclaimable, and never reports less than total - available.
func memUsed(m map[string]int64, unified bool) (int64, bool) {
	total, okT := m["MemTotal"]
	avail, okA := m["MemAvailable"]
	if !okT || !okA {
		return 0, false
	}
	used := total - avail
	if !unified {
		return used, true
	}
	free, okF := m["MemFree"]
	cached, okC := m["Cached"]
	mapped, okM := m["Mapped"]
	if !okF || !okC || !okM {
		return used, true
	}
	reclaim := max(0, cached-m["Shmem"]-mapped) + m["Buffers"] + m["SReclaimable"]
	return min(total, max(used, total-free-reclaim)), true
}

func (c *linux) collectMem(s *proto.Sample) {
	b := c.read("/proc/meminfo")
	if b == nil {
		return
	}
	m := parseMeminfo(b)
	if used, ok := memUsed(m, c.unifiedMem()); ok {
		s.MemUsed = proto.I64(used)
	}
	if v, ok := m["Cached"]; ok {
		s.MemCached = proto.I64(v)
	}
	if v, ok := m["MemFree"]; ok {
		s.MemFree = proto.I64(v)
	}
	st, ok1 := m["SwapTotal"]
	sf, ok2 := m["SwapFree"]
	if ok1 && ok2 {
		s.SwapTotal = proto.I64(st)
		s.SwapUsed = proto.I64(st - sf)
	}
}

func (c *linux) collectDisk(s *proto.Sample, now time.Time, dt time.Duration) {
	if now.Sub(c.diskDevsAt) >= time.Minute {
		c.refreshDisks(now)
	}
	if b := c.read("/proc/diskstats"); b != nil && len(c.diskDevs) > 0 {
		var rd, wr uint64
		cur := map[string][2]uint64{}
		for len(b) > 0 {
			line := b
			if i := bytes.IndexByte(b, '\n'); i >= 0 {
				line, b = b[:i], b[i+1:]
			} else {
				b = nil
			}
			f := bytes.Fields(line)
			if len(f) < 10 {
				continue
			}
			name := string(f[2])
			found := false
			for _, d := range c.diskDevs {
				if d == name {
					found = true
					break
				}
			}
			if !found {
				continue
			}
			r, _ := strconv.ParseUint(string(f[5]), 10, 64)
			w, _ := strconv.ParseUint(string(f[9]), 10, 64)
			rd += r * 512
			wr += w * 512
			cur[name] = [2]uint64{r * 512, w * 512}
		}
		if c.havePrevDsk && dt > 0 {
			s.DiskRead = Rate(c.prevRd, rd, dt)
			s.DiskWrite = Rate(c.prevWr, wr, dt)
			if ds := c.info.Disks; len(ds) > 1 {
				s.Disks = make([]proto.DiskRate, len(ds))
				for i, d := range ds {
					p, okP := c.prevDev[d.Dev]
					n, okN := cur[d.Dev]
					if okP && okN {
						s.Disks[i] = proto.DiskRate{Read: Rate(p[0], n[0], dt), Write: Rate(p[1], n[1], dt)}
					}
				}
			}
		}
		c.prevDev = cur
		c.prevRd, c.prevWr, c.havePrevDsk = rd, wr, true
	}
	if now.Sub(c.diskSpaceAt) >= 10*time.Second {
		var st syscall.Statfs_t
		if err := syscall.Statfs("/", &st); err == nil {
			bs := int64(st.Bsize)
			c.diskTotal = int64(st.Blocks) * bs
			c.diskUsed = (int64(st.Blocks) - int64(st.Bavail)) * bs // reserved blocks count as used
		}
		c.diskSpaceAt = now
	}
	if c.diskTotal > 0 {
		s.DiskUsed, s.DiskTotal = proto.I64(c.diskUsed), proto.I64(c.diskTotal)
	}
}

func (c *linux) collectNet(s *proto.Sample, now time.Time, dt time.Duration) {
	if len(c.netIfs) == 0 {
		return
	}
	var rx, tx uint64
	for _, n := range c.netIfs {
		base := "/sys/class/net/" + n + "/statistics/"
		r, ok1 := readUint(base + "rx_bytes")
		t, ok2 := readUint(base + "tx_bytes")
		if !ok1 || !ok2 { // adapter gone; the next refreshNet drops it
			c.havePrevNt = false
			return
		}
		rx, tx = rx+r, tx+t
	}
	s.NetRxTotal, s.NetTxTotal = proto.I64(int64(rx)), proto.I64(int64(tx))
	if c.havePrevNt && dt > 0 {
		s.NetRx = Rate(c.prevRx, rx, dt)
		s.NetTx = Rate(c.prevTx, tx, dt)
	}
	c.prevRx, c.prevTx, c.havePrevNt = rx, tx, true
}

func (c *linux) collectGPU(s *proto.Sample) {
	if c.nv != nil {
		s.GPU = c.nv.Sample()
	}
	if len(c.amd) > 0 {
		// AMD samples sit after the NVIDIA ones, at the index GPUInfo gave them.
		nv := make([]proto.GPUSample, c.nvN, c.nvN+len(c.amd))
		copy(nv, s.GPU)
		s.GPU = append(nv, make([]proto.GPUSample, len(c.amd))...)
		for i := range c.amd {
			a, g := &c.amd[i], &s.GPU[c.nvN+i]
			if a.thm {
				if b, err := os.ReadFile(filepath.Join(a.dir, "gpu_metrics")); err == nil {
					if t, ok := amdV3Thm(b); ok {
						if a.haveThm {
							g.Hot = grew(a.prevThm.gfx, t.gfx) || grew(a.prevThm.soc, t.soc)
							if a.info.Integrated && c.cpuFromAPU {
								s.CPUHot = grew(a.prevThm.core, t.core)
							}
						}
						a.prevThm, a.haveThm = t, true
					}
				}
			}
			if v, ok := readUint(a.dir + "/gpu_busy_percent"); ok {
				g.Util = proto.U16(proto.PerMille(float64(v) / 100))
			}
			if v, ok := readUint(a.dir + "/mem_info_vram_used"); ok {
				if !a.gtt {
					g.MemUsed = proto.I64(int64(v))
				} else if gv, ok := readUint(a.dir + "/mem_info_gtt_used"); ok {
					g.MemUsed = proto.I64(int64(v + gv)) // only both halves, never a misleading half
				}
			}
			if a.temp != "" {
				if v, ok := readUint(a.temp); ok {
					g.Temp = proto.F64(float64(v) / 1000)
					if !a.thm {
						g.Hot = atLimit(*g.Temp, a.info.TempLimit)
					}
				}
			}
			if a.power != "" {
				if v, ok := readUint(a.power); ok {
					g.Power = proto.F64(float64(v) / 1e6)
				}
			}
			if a.clock != "" {
				if v, ok := readUint(a.clock); ok {
					g.Clock = proto.Int(int(v / 1_000_000))
				}
			}
			if a.memClock != "" {
				if v, ok := readUint(a.memClock); ok && v > 0 {
					g.MemClock = proto.Int(int(v / 1_000_000))
				}
			} else if a.uclkOff > 0 {
				if v, ok := amdMetricU16(a.dir, a.uclkOff); ok {
					g.MemClock = proto.Int(int(v))
				}
			}
			if a.fan != "" {
				if v, ok := readUint(a.fan); ok {
					g.FanRPM = proto.Int(int(v)) // 0 is a real reading: the fan stopped
				}
			}
		}
	}
}

func (c *linux) uptime() (float64, bool) {
	f := strings.Fields(readTrim("/proc/uptime"))
	if len(f) == 0 {
		return 0, false
	}
	v, err := strconv.ParseFloat(f[0], 64)
	return v, err == nil
}

func (c *linux) collectMisc(s *proto.Sample) {
	if up, ok := c.uptime(); ok {
		s.Uptime = proto.I64(int64(up))
	}
	if c.batDir != "" {
		if v, ok := readUint(c.batDir + "/capacity"); ok {
			s.Battery = proto.Int(int(v))
		}
		switch readTrim(c.batDir + "/status") {
		case "Charging":
			s.BatState = proto.BatCharging
		case "Discharging":
			s.BatState = proto.BatDischarging
		case "Full", "Not charging":
			s.BatState = proto.BatFull
		}
	}
}
