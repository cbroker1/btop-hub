//go:build linux

package collect

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	"btophub/internal/proto"
)

// USB4 / Thunderbolt cables between two computers. The kernel's thunderbolt-net driver brings up one
// network interface per cable, and takes it away when the cable (or the other machine) goes. Such a
// link has no default route, so the network strip does not count it; it is reported on its own, per
// USB4 port of this machine.

// usb4Port is one USB4 port of this machine, by position: the kernel's interface names
// (thunderbolt0, thunderbolt1) follow the order in which cables came up, not the ports.
type usb4Port struct {
	ctl   string // sysfs path of the port's USB4 controller, a PCI device; it orders the ports
	num   int    // port number on that controller
	ifc   string // the interface its cable brought up, "" while there is none
	stats string // that interface's statistics directory, under the port's own device path
}

func (p usb4Port) same(q usb4Port) bool { return p.ctl == q.ctl && p.num == q.num }

// linkCounters are a port's byte counters at the previous sample.
type linkCounters struct {
	rx, tx uint64
	have   bool
}

const thunderboltNet = "thunderbolt-net"

// findUSB4Ports lists the USB4 ports under a sysfs root (/sys) with the interface of each connected
// cable. Order: controller by PCI address, then port number, so a port keeps its place whichever
// cable is plugged in first, and whichever controller the kernel calls domain0.
func findUSB4Ports(sys string) []usb4Port {
	var ports []usb4Port
	index := func(ctl string, num int) int {
		k := slices.IndexFunc(ports, usb4Port{ctl: ctl, num: num}.same)
		if k < 0 {
			ports = append(ports, usb4Port{ctl: ctl, num: num})
			k = len(ports) - 1
		}
		return k
	}
	domains, _ := filepath.Glob(filepath.Join(sys, "bus/thunderbolt/devices/domain*"))
	for _, d := range domains {
		dir, err := filepath.EvalSymlinks(d) // <controller>/domainN; its host router is N-0
		if err != nil {
			continue
		}
		found, _ := filepath.Glob(filepath.Join(dir, "*-0", "usb4_port*"))
		for _, f := range found {
			if n, err := strconv.Atoi(strings.TrimPrefix(filepath.Base(f), "usb4_port")); err == nil {
				index(filepath.Dir(dir), n)
			}
		}
	}
	ifs, _ := os.ReadDir(filepath.Join(sys, "class/net"))
	for _, e := range ifs {
		base := filepath.Join(sys, "class/net", e.Name())
		if drv, err := os.Readlink(filepath.Join(base, "device/driver")); err != nil || filepath.Base(drv) != thunderboltNet {
			continue
		}
		// The device is a service of the other machine, <domain>-<route>.<service>, under the host
		// router: .../domain1/1-0/1-2/1-2.0. The route's lowest byte is the port on the host router.
		dev, err := filepath.EvalSymlinks(filepath.Join(base, "device"))
		if err != nil {
			continue
		}
		name, _, _ := strings.Cut(filepath.Base(dev), ".")
		dom, route, ok := strings.Cut(name, "-")
		r, err := strconv.ParseUint(route, 16, 64)
		i := strings.Index(dev, "/"+dom+"-0/")
		if !ok || err != nil || i < 0 {
			continue
		}
		k := index(filepath.Dir(dev[:i]), int(r&0xff))
		ports[k].ifc, ports[k].stats = e.Name(), filepath.Join(dev, "net", e.Name(), "statistics")
	}
	sort.Slice(ports, func(a, b int) bool {
		if ports[a].ctl != ports[b].ctl {
			return ports[a].ctl < ports[b].ctl
		}
		return ports[a].num < ports[b].num
	})
	return ports
}

// refreshLinks looks for cables. A machine reports its USB4 ports, all of them, once a cable to
// another computer has been seen on one; from then on a port stays listed while its cable is out.
func (c *linux) refreshLinks(now time.Time) {
	c.linksAt = now
	found := findUSB4Ports(sysfsRoot)
	if len(c.links) == 0 && !slices.ContainsFunc(found, func(p usb4Port) bool { return p.ifc != "" }) {
		c.sources["links"] = "none: no network interface of a USB4 cable (driver " + thunderboltNet + ")"
		return
	}
	for _, p := range c.links { // a list never shrinks or reorders: samples refer to it by position
		if !slices.ContainsFunc(found, p.same) {
			p.ifc, p.stats = "", ""
			found = append(found, p)
		}
	}
	if len(c.links) > 0 {
		sort.SliceStable(found, func(a, b int) bool {
			ia, ib := slices.IndexFunc(c.links, found[a].same), slices.IndexFunc(c.links, found[b].same)
			return ia >= 0 && (ib < 0 || ia < ib)
		})
	}
	if len(found) > proto.MaxLinks {
		found = found[:proto.MaxLinks]
	}
	prev := make([]linkCounters, len(found))
	infos := make([]proto.LinkInfo, len(found))
	var names []string
	for i, p := range found {
		if i < len(c.links) && c.links[i] == p {
			prev[i] = c.prevLinks[i]
		}
		if p.ifc == "" {
			if i < len(c.linkInfo) { // keep the speed it had: the page's scale is the fastest port's
				infos[i].LinkBps = c.linkInfo[i].LinkBps
			}
			names = append(names, "no cable")
			continue
		}
		ni := describeNetIf(p.ifc, "wired")
		infos[i] = proto.LinkInfo{Name: p.ifc, Addr: ni.Addr, LinkBps: ni.LinkBps}
		names = append(names, p.ifc)
	}
	c.links, c.prevLinks, c.linkInfo = found, prev, infos
	c.sources["links"] = fmt.Sprintf("USB4 ports 1 to %d: %s (%s, /sys/class/net/*/statistics)", len(found), strings.Join(names, ", "), thunderboltNet)
}

// collectLinks reads the cables' counters. A port without a cable gives an empty entry.
func (c *linux) collectLinks(s *proto.Sample, now time.Time, dt time.Duration) {
	if len(c.links) == 0 {
		return
	}
	s.Links = make([]proto.LinkRate, len(c.links))
	out := false
	for i, p := range c.links {
		prev := &c.prevLinks[i]
		var rx, tx uint64
		ok := p.stats != ""
		if ok {
			var ok1, ok2 bool
			rx, ok1 = readUint(filepath.Join(p.stats, "rx_bytes"))
			tx, ok2 = readUint(filepath.Join(p.stats, "tx_bytes"))
			ok = ok1 && ok2
		}
		if !ok { // no cable, or it was just pulled
			*prev, out = linkCounters{}, true
			continue
		}
		if prev.have && dt > 0 {
			s.Links[i] = proto.LinkRate{Rx: Rate(prev.rx, rx, dt), Tx: Rate(prev.tx, tx, dt)}
		}
		*prev = linkCounters{rx, tx, true}
	}
	if out && now.Sub(c.linksAt) >= 2*time.Second { // notice a cable coming back sooner than the 10 s refresh
		c.refreshLinks(now)
	}
}
