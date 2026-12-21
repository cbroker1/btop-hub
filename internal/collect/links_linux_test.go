//go:build linux

package collect

import (
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"btophub/internal/proto"
)

// fakeUSB4 is a sysfs tree with USB4 host routers and the network interfaces of connected cables.
type fakeUSB4 struct {
	t   *testing.T
	sys string
}

func (f fakeUSB4) link(target, name string) {
	f.t.Helper()
	if err := os.MkdirAll(filepath.Dir(name), 0o755); err != nil {
		f.t.Fatal(err)
	}
	if err := os.Symlink(target, name); err != nil {
		f.t.Fatal(err)
	}
}

// router adds host router <domain>-0 at a PCI address, with its ports.
func (f fakeUSB4) router(pci, domain string, ports ...string) string {
	f.t.Helper()
	dir := filepath.Join(f.sys, "devices/pci0000:00", pci, "domain"+domain)
	for _, p := range ports {
		put(f.t, filepath.Join(dir, domain+"-0", "usb4_port"+p, "link"), "none\n")
	}
	f.link(dir, filepath.Join(f.sys, "bus/thunderbolt/devices/domain"+domain))
	return dir
}

// cable brings up interface name for the computer at route on a router's domain; the returned
// function pulls it again.
func (f fakeUSB4) cable(domainDir, domain, route, name string, rx, tx string) (stats string, pull func()) {
	f.t.Helper()
	dev := filepath.Join(domainDir, domain+"-0", domain+"-"+route, domain+"-"+route+".0")
	net := filepath.Join(dev, "net", name)
	put(f.t, filepath.Join(net, "statistics/rx_bytes"), rx+"\n")
	put(f.t, filepath.Join(net, "statistics/tx_bytes"), tx+"\n")
	f.link("../../../../bus/thunderbolt/drivers/thunderbolt-net", filepath.Join(dev, "driver"))
	f.link(dev, filepath.Join(net, "device"))
	f.link(net, filepath.Join(f.sys, "class/net", name))
	return filepath.Join(net, "statistics"), func() {
		os.Remove(filepath.Join(f.sys, "class/net", name))
		os.RemoveAll(filepath.Dir(dev))
	}
}

func names(ports []usb4Port) (out []string) {
	for _, p := range ports {
		out = append(out, p.ifc)
	}
	return out
}

func equal(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// The Z13's layout on 2026-12-20: two host routers with one port each, and the kernel's interface
// numbers the other way round than the ports. A port keeps its place when either cable is out.
func TestFindUSB4Ports(t *testing.T) {
	f := fakeUSB4{t, t.TempDir()}
	d0 := f.router("0000:c6:00.5", "0", "2")
	d1 := f.router("0000:c6:00.6", "1", "2")
	if err := os.MkdirAll(filepath.Join(f.sys, "class/net/lo"), 0o755); err != nil {
		t.Fatal(err)
	}
	wifi := filepath.Join(f.sys, "devices/pci0000:00/0000:c2:00.0")
	f.link("../../../bus/pci/drivers/mt7925e", filepath.Join(wifi, "driver"))
	f.link(wifi, filepath.Join(f.sys, "class/net/wlp194s0/device"))

	if got := names(findUSB4Ports(f.sys)); !equal(got, []string{"", ""}) {
		t.Errorf("no cable: %q", got)
	}
	_, pull0 := f.cable(d1, "1", "2", "thunderbolt0", "0", "0")
	if got := names(findUSB4Ports(f.sys)); !equal(got, []string{"", "thunderbolt0"}) {
		t.Errorf("cable in the second port only: %q", got)
	}
	stats, _ := f.cable(d0, "0", "2", "thunderbolt1", "7", "9")
	ports := findUSB4Ports(f.sys)
	if got := names(ports); !equal(got, []string{"thunderbolt1", "thunderbolt0"}) {
		t.Errorf("both cables: %q", got)
	}
	if ports[0].stats != stats || ports[0].num != 2 {
		t.Errorf("first port: %+v, want statistics in %s", ports[0], stats)
	}
	pull0()
	if got := names(findUSB4Ports(f.sys)); !equal(got, []string{"thunderbolt1", ""}) {
		t.Errorf("second cable pulled: %q", got)
	}
}

// One host router with two ports, one of them reached through a dock (route 0x301 starts at port 1),
// and a kernel that does not list the ports themselves.
func TestFindUSB4PortsOneRouter(t *testing.T) {
	f := fakeUSB4{t, t.TempDir()}
	d := f.router("0000:72:00.0", "0", "1", "3")
	f.cable(d, "0", "3", "thunderbolt0", "0", "0")
	f.cable(d, "0", "301", "thunderbolt1", "0", "0")
	if got := names(findUSB4Ports(f.sys)); !equal(got, []string{"thunderbolt1", "thunderbolt0"}) {
		t.Errorf("two ports: %q", got)
	}
	g := fakeUSB4{t, t.TempDir()}
	g.cable(g.router("0000:72:00.0", "0"), "0", "3", "thunderbolt0", "0", "0")
	if got := names(findUSB4Ports(g.sys)); !equal(got, []string{"thunderbolt0"}) {
		t.Errorf("no usb4_port entries: %q", got)
	}
	if got := findUSB4Ports(t.TempDir()); len(got) != 0 {
		t.Errorf("no USB4 at all: %+v", got)
	}
}

// Rates come from each port's own counters; a pulled cable gives an empty entry in its place, and
// one that comes back (counters start over) is primed before it counts.
func TestCollectLinks(t *testing.T) {
	f := fakeUSB4{t, t.TempDir()}
	d0, d1 := f.router("0000:c6:00.5", "0", "2"), f.router("0000:c6:00.6", "1", "2")
	s0, _ := f.cable(d0, "0", "2", "thunderbolt1", "1000", "5000")
	_, pull := f.cable(d1, "1", "2", "thunderbolt0", "0", "0")
	c := &linux{sources: map[string]string{}, links: findUSB4Ports(f.sys)}
	c.prevLinks = make([]linkCounters, len(c.links))
	now := time.Now()
	c.linksAt = now.Add(time.Hour) // keep it from looking at the real /sys
	take := func() []proto.LinkRate {
		var s proto.Sample
		c.collectLinks(&s, now, time.Second)
		return s.Links
	}
	if got := take(); len(got) != 2 || got[0].Rx != nil || got[1].Tx != nil {
		t.Fatalf("first sample only primes the counters: %+v", got)
	}
	put(t, filepath.Join(s0, "rx_bytes"), "701000\n")
	put(t, filepath.Join(s0, "tx_bytes"), "5000\n")
	got := take()
	if got[0].Rx == nil || *got[0].Rx != 700000 || *got[0].Tx != 0 || got[1].Rx == nil || *got[1].Rx != 0 {
		t.Errorf("rates: %+v", got)
	}
	pull()
	if got = take(); len(got) != 2 || got[0].Rx == nil || got[1].Rx != nil || got[1].Tx != nil {
		t.Errorf("pulled cable: %+v", got)
	}
	f.cable(d1, "1", "2", "thunderbolt0", "400", "400")
	if got = take(); got[1].Rx != nil {
		t.Errorf("a cable that comes back is primed first: %+v", got)
	}
	if got = take(); got[1].Rx == nil || *got[1].Rx != 0 {
		t.Errorf("a cable that came back: %+v", got)
	}
	if got := (&linux{}); true {
		var s proto.Sample
		if got.collectLinks(&s, now, time.Second); s.Links != nil {
			t.Errorf("a machine without cables reports none: %+v", s.Links)
		}
	}
}

// tick runs the collector for n seconds, with the Info call's 10 s refresh, and returns the last sample.
func tick(c *linux, now *time.Time, n int) (s proto.Sample) {
	for ; n > 0; n-- {
		*now = now.Add(time.Second)
		if now.Sub(c.linksAt) >= 10*time.Second {
			c.refreshLinks(*now)
		}
		s = proto.Sample{}
		c.collectLinks(&s, *now, time.Second)
	}
	return s
}

// A port keeps its place in the list through everything that happens to cables, and its traffic with
// it: a machine that starts without cables, the second port's cable first, cables pulled and back with
// each other's interface names, the driver loaded again with the controllers in the other order.
func TestLinksKeepTheirPlaces(t *testing.T) {
	f := fakeUSB4{t, t.TempDir()}
	old := sysfsRoot
	sysfsRoot = f.sys
	t.Cleanup(func() { sysfsRoot = old })
	first, second := "0000:c6:00.5", "0000:c6:00.6"
	d0, d1 := f.router(first, "0", "2"), f.router(second, "1", "2")
	c, now := &linux{sources: map[string]string{}}, time.Now()
	c.refreshLinks(now)
	if s := tick(c, &now, 12); s.Links != nil || c.linkInfo != nil {
		t.Fatalf("no cable was ever in: %+v %+v", s.Links, c.linkInfo)
	}
	// check that the ports hold these interfaces, and that bytes counted on the first port's cable and
	// on the second's show up in their own places.
	check := func(what string, ifs []string, stats ...string) {
		t.Helper()
		if got := names(c.links); !equal(got, ifs) {
			t.Fatalf("%s: ports hold %q, want %q", what, got, ifs)
		}
		for i, l := range c.linkInfo {
			if l.Name != ifs[i] {
				t.Errorf("%s: info %d is %+v, want %q", what, i, l, ifs[i])
			}
		}
		tick(c, &now, 1) // prime
		for i, dir := range stats {
			if dir != "" {
				v, _ := readUint(filepath.Join(dir, "rx_bytes"))
				put(t, filepath.Join(dir, "rx_bytes"), strconv.FormatUint(v+uint64(1000*(i+1)), 10)+"\n")
			}
		}
		got := tick(c, &now, 1).Links
		for i, dir := range stats {
			if (got[i].Rx == nil) != (dir == "") || (dir != "" && *got[i].Rx != int64(1000*(i+1))) {
				t.Errorf("%s: port %d has the wrong rate: %+v", what, i, got)
			}
		}
	}
	s1, pull1 := f.cable(d1, "1", "2", "thunderbolt0", "0", "0")
	put(t, filepath.Join(f.sys, "class/net/thunderbolt0/speed"), "20000\n")
	tick(c, &now, 10)
	check("the second port's cable first", []string{"", "thunderbolt0"}, "", s1)
	s0, pull0 := f.cable(d0, "0", "2", "thunderbolt1", "0", "0")
	put(t, filepath.Join(f.sys, "class/net/thunderbolt1/speed"), "40000\n")
	tick(c, &now, 3) // an empty port is looked at every 2 s
	check("both cables", []string{"thunderbolt1", "thunderbolt0"}, s0, s1)

	pull0()
	tick(c, &now, 3)
	check("first cable out", []string{"", "thunderbolt0"}, "", s1)
	if c.linkInfo[0].LinkBps != 40e9 || c.linkInfo[1].LinkBps != 20e9 {
		t.Errorf("a port keeps the last speed it had: %+v", c.linkInfo)
	}
	pull1()
	s0, pull0 = f.cable(d0, "0", "2", "thunderbolt0", "0", "0")
	s1, pull1 = f.cable(d1, "1", "2", "thunderbolt1", "0", "0")
	tick(c, &now, 3)
	check("back with each other's names", []string{"thunderbolt0", "thunderbolt1"}, s0, s1)

	remove := func(d string) {
		os.Remove(filepath.Join(f.sys, "bus/thunderbolt/devices", filepath.Base(d)))
		os.RemoveAll(d)
	}
	pull0()
	remove(d0)
	tick(c, &now, 3)
	check("first controller gone", []string{"", "thunderbolt1"}, "", s1)
	pull1()
	remove(d1)
	tick(c, &now, 3)
	check("driver unloaded", []string{"", ""}, "", "")
	d1, d0 = f.router(second, "0", "2"), f.router(first, "1", "2")
	s1, _ = f.cable(d1, "0", "2", "thunderbolt0", "0", "0")
	s0, _ = f.cable(d0, "1", "2", "thunderbolt1", "0", "0")
	tick(c, &now, 3)
	check("controllers in the other order", []string{"thunderbolt1", "thunderbolt0"}, s0, s1)
}

// The counters survive a look for cables: a refresh between two samples costs no rate.
func TestRefreshLinksKeepsCounters(t *testing.T) {
	f := fakeUSB4{t, t.TempDir()}
	old := sysfsRoot
	sysfsRoot = f.sys
	t.Cleanup(func() { sysfsRoot = old })
	stats, _ := f.cable(f.router("0000:c6:00.5", "0", "2"), "0", "2", "thunderbolt0", "100", "0")
	c, now := &linux{sources: map[string]string{}}, time.Now()
	c.refreshLinks(now)
	tick(c, &now, 1)
	put(t, filepath.Join(stats, "rx_bytes"), "900\n")
	c.refreshLinks(now)
	if got := tick(c, &now, 1).Links; got[0].Rx == nil || *got[0].Rx != 800 {
		t.Errorf("rate across a refresh: %+v", got)
	}
}

// More ports than the hub accepts: the list stops at its limit, so the machine is not refused.
func TestLinksLimit(t *testing.T) {
	f := fakeUSB4{t, t.TempDir()}
	old := sysfsRoot
	sysfsRoot = f.sys
	t.Cleanup(func() { sysfsRoot = old })
	d := f.router("0000:c6:00.5", "0", "1", "2", "3", "4", "5", "6", "7", "8", "9")
	f.cable(d, "0", "1", "thunderbolt0", "0", "0")
	c, now := &linux{sources: map[string]string{}}, time.Now()
	c.refreshLinks(now)
	if s := tick(c, &now, 1); len(c.linkInfo) != proto.MaxLinks || len(s.Links) != proto.MaxLinks {
		t.Errorf("%d ports in the info, %d in the sample, want %d", len(c.linkInfo), len(s.Links), proto.MaxLinks)
	}
}
