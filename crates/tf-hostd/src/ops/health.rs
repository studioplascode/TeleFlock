//! How the host is doing (`HostHealth`, §3.36), sampled with every health tick (5 s, while an app is
//! connected): CPU, load, memory and swap, the disks the agents use, waits for a disk, traffic, the
//! CPU's temperature, uptime. Linux reads a handful of files under `/proc` and `/sys`, macOS and
//! Windows ask `sysinfo` (and leave the last three measurements out); no process is ever started.
//!
//! **Which disks.** omp's sessions and herdr's worktrees are in the home folder, so `disk_free` and
//! `disk_total` are its file system's. Builds fail just as well when another one runs full, so
//! `disks` lists the ones the agents' work folders, temporary files, Docker and the system are on
//! where that is a different one, each space once: a device mounted twice (bind mounts, btrfs
//! subvolumes) or known by two names (datasets of one ZFS pool, APFS volumes) counts as one. Left out
//! are mounts that are no disk (`tmpfs`, `overlay`), that nothing can write to (snaps, sealed system
//! volumes) and network shares, where asking a server that is gone would hang the tick.
//!
//! **Cost.** Where to measure (the mount table, the default route's interfaces, the CPU's sensor) is
//! looked up once a minute ([`Sampler::look`]). A sample in between is seven short reads under
//! `/proc` and `/sys` and one `statvfs` per disk (`sample_cost` below prints what both take).

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use tf_proto::{DiskSpace, HostHealth};

use crate::ops::fs::home_dir;
use crate::ops::host::omp_agent_dir;

pub use platform::{load1, memory};

/// Mounts, interfaces and sensors rarely change: how often [`Sampler::look`] is due.
const LOOK_EVERY: Duration = Duration::from_secs(60);
/// CPU time and traffic are measured over an interval; a sampler that has none yet waits this long.
const FIRST_INTERVAL: Duration = Duration::from_millis(100);

/// The host's memory, in bytes ([`memory`]).
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Memory {
    pub total: u64,
    pub available: u64,
    pub swap_total: u64,
    pub swap_free: u64,
    /// Percent of the last 10 s in which a process waited for memory. Only Linux tells.
    pub waits: Option<f32>,
}

/// Host samples, CPU and traffic measured since the previous one. One per state store: each board
/// measures between its own health ticks.
#[derive(Default)]
pub struct Sampler {
    looked: Option<Instant>,
    host: platform::Host,
}

impl Sampler {
    pub fn look_due(&self) -> bool {
        self.looked.is_none_or(|at| at.elapsed() >= LOOK_EVERY)
    }

    /// Looks up where to measure. `work`: the folders the agents work in.
    pub fn look(&mut self, work: &[String]) {
        let own = platform::FOLDERS.iter().map(PathBuf::from).chain([std::env::temp_dir(), omp_agent_dir()]);
        self.host.look(own.chain(work.iter().map(PathBuf::from)).collect());
        self.looked = Some(Instant::now());
    }

    /// Starts the interval anew: the next sample measures from here, not from before a pause.
    pub fn restart(&mut self) {
        self.host.restart();
    }

    /// The agents' loads (`HostHealth.agents`) are the state store's to fill in ([`crate::state::loads`]).
    pub fn sample(&mut self) -> HostHealth {
        self.host.sample()
    }
}

/// One entry of the mount table.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Mount {
    at: PathBuf,
    /// The device, dataset or share mounted there.
    source: String,
    /// Agents can fill it: a disk of this host, not read-only.
    disk: bool,
}

/// The mount `folder` is on: the deepest one above it, the later of two at the same place.
fn mount_of<'a>(mounts: &'a [Mount], folder: &Path) -> Option<&'a Mount> {
    mounts.iter().filter(|m| folder.starts_with(&m.at)).max_by_key(|m| m.at.components().count())
}

/// The disks besides `home`'s that `folders` are on, each device once, by mount point.
fn further<'a>(mounts: &'a [Mount], home: Option<&Mount>, folders: &[PathBuf]) -> Vec<&'a Mount> {
    let mut out: Vec<&Mount> = folders.iter().filter_map(|f| mount_of(mounts, f)).filter(|m| m.disk).collect();
    out.sort_by(|a, b| a.at.cmp(&b.at));
    let mut seen: HashSet<&str> = home.iter().map(|h| h.source.as_str()).collect();
    out.retain(|m| seen.insert(&m.source));
    out
}

/// `HostHealth.disks`: the home folder's space (0 in all: unknown, a home on a network drive), then
/// `others`, each space once. Empty when there are no others.
fn spaces(home: &DiskSpace, others: impl Iterator<Item = DiskSpace>) -> Vec<DiskSpace> {
    let mut out = Vec::new();
    for d in others {
        if !same_space(home, &d) && !out.iter().any(|o| same_space(o, &d)) {
            out.push(d);
        }
    }
    if !out.is_empty() && home.total > 0 {
        out.insert(0, home.clone());
    }
    out
}

/// Two names for one space: as much free on both, give or take what was written between the two
/// reads. Datasets of a ZFS pool differ in size all the same; two nearly full disks of different
/// sizes are two.
fn same_space(a: &DiskSpace, b: &DiskSpace) -> bool {
    const APART: u64 = 16 << 20;
    a.free.abs_diff(b.free) <= APART && (a.total == b.total || a.free >= 1 << 30)
}

#[cfg(target_os = "linux")]
mod platform {
    use super::*;

    /// Folders of the host's own the agents' tools fill: the system's, its caches and logs, Docker's
    /// (containerd keeps the images of a newer one).
    pub(super) const FOLDERS: &[&str] = &["/", "/var", "/var/lib/docker", "/var/lib/containerd"];

    /// The host's 1-minute load average (`HostHealth::load1`), on its own.
    pub fn load1() -> f32 {
        read("/proc/loadavg").split_whitespace().next().and_then(|v| v.parse().ok()).unwrap_or(0.0)
    }

    /// The host's memory (`HostHealth`'s `mem_*` and `swap_*`), on its own. ZFS's read cache counts as
    /// available here: it gives way like the kernel's own, and on such a host it takes what is free.
    pub fn memory() -> Memory {
        let mut m = Memory { waits: pressure(&read("/proc/pressure/memory")), ..Memory::parse(&read("/proc/meminfo")) };
        let cache = zfs_cache(&read("/proc/spl/kstat/zfs/arcstats"));
        // In a container with a `/proc/meminfo` of its own (lxcfs) the cache is the machine's, not its.
        if cache > 0 && !read("/proc/self/mountinfo").lines().any(|l| l.split(' ').nth(4) == Some("/proc/meminfo")) {
            m.available = (m.available + cache).min(m.total);
        }
        m
    }

    /// The part of ZFS's read cache programs can have (`arcstats`: `<name> <type> <bytes>` lines).
    pub(super) fn zfs_cache(stats: &str) -> u64 {
        let bytes = |name: &str| stats.lines().map(|l| l.split_whitespace().collect::<Vec<_>>()).find(|f| f.len() == 3 && f[0] == name).and_then(|f| f[2].parse::<u64>().ok());
        bytes("size").unwrap_or(0).saturating_sub(bytes("c_min").unwrap_or(0))
    }

    /// A file under `/proc` or `/sys`; empty when it can't be read.
    fn read(path: impl AsRef<Path>) -> String {
        std::fs::read_to_string(path).unwrap_or_default()
    }

    #[derive(Default)]
    pub(super) struct Host {
        /// Where the home folder's file system is mounted.
        home_at: PathBuf,
        /// Mount points of the further disks.
        disks: Vec<PathBuf>,
        uplinks: Vec<String>,
        /// The file with the CPU's temperature.
        sensor: Option<PathBuf>,
        prev: Option<Counters>,
    }

    /// What counts up: read at each sample, the difference is the interval's.
    struct Counters {
        at: Instant,
        cpu: Option<Cpu>,
        net: Option<Traffic>,
    }

    impl Host {
        pub(super) fn look(&mut self, folders: Vec<PathBuf>) {
            let mounts = parse_mounts(&read("/proc/self/mountinfo"));
            let mut folders = resolved(&mounts, folders);
            // On WSL the distribution's own disk is a file on a Windows drive, usually C:, and full when that is.
            folders.extend(mounts.iter().filter(|m| matches!(m.source.as_str(), "C:" | "C:\\")).map(|m| m.at.clone()));
            let home = home_dir();
            let home = mount_of(&mounts, &home.canonicalize().unwrap_or(home));
            self.disks = further(&mounts, home, &folders).into_iter().map(|m| m.at.clone()).collect();
            self.home_at = home.map_or_else(|| "/".into(), |m| m.at.clone());
            self.sensor = cpu_sensor(Path::new("/sys/class/hwmon"));
            let uplinks = uplinks(&read_start("/proc/net/route"), || read("/proc/net/ipv6_route"));
            if uplinks != self.uplinks {
                self.uplinks = uplinks;
                // Other interfaces have counted something else so far.
                if let Some(prev) = &mut self.prev {
                    prev.net = None;
                }
            }
        }

        pub(super) fn restart(&mut self) {
            self.prev = Some(self.counters());
        }

        fn counters(&self) -> Counters {
            let net = if self.uplinks.is_empty() { None } else { traffic(&read("/proc/net/dev"), &self.uplinks) };
            Counters { at: Instant::now(), cpu: cpu_time(&read("/proc/stat")), net }
        }

        pub(super) fn sample(&mut self) -> HostHealth {
            let prev = self.prev.take().unwrap_or_else(|| {
                let first = self.counters();
                std::thread::sleep(FIRST_INTERVAL);
                first
            });
            let now = self.counters();
            let net = prev.net.as_ref().zip(now.net.as_ref()).and_then(|(a, b)| b.per_second(a, now.at - prev.at));
            let cpu_pct = prev.cpu.zip(now.cpu).map_or(0.0, |(a, b)| b.busy_pct(a));
            self.prev = Some(now);
            let mem = Memory::parse(&read("/proc/meminfo"));
            let home = space(&home_dir(), &self.home_at).unwrap_or_else(|| DiskSpace { mount: self.home_at.display().to_string(), free: 0, total: 0 });
            HostHealth {
                at: crate::util::now_ms(),
                cpu_pct,
                cores: std::thread::available_parallelism().map_or(1, |n| n.get() as u32),
                load1: load1(),
                mem_used: mem.total.saturating_sub(mem.available),
                mem_total: mem.total,
                disk_free: home.free,
                disk_total: home.total,
                uptime_s: read("/proc/uptime").split_whitespace().next().and_then(|v| v.parse::<f64>().ok()).unwrap_or(0.0) as u64,
                disks: spaces(&home, self.disks.iter().filter_map(|at| space(at, at))),
                swap_used: (mem.swap_total > 0).then(|| mem.swap_total.saturating_sub(mem.swap_free)),
                swap_total: (mem.swap_total > 0).then_some(mem.swap_total),
                io_wait: pressure(&read("/proc/pressure/io")),
                net_down: net.map(|n| n.down),
                net_up: net.map(|n| n.up),
                cpu_temp: self.sensor.as_ref().and_then(|s| read(s).trim().parse::<f32>().ok()).map(|milli| milli / 1000.0),
                agents: Vec::new(),
            }
        }
    }

    /// `folders` where they are, not where a link to them is (`~/work` → `/data/work`). One on a network
    /// share stays as it is: a server that is gone would not answer.
    pub(super) fn resolved(mounts: &[Mount], folders: Vec<PathBuf>) -> Vec<PathBuf> {
        let real = |f: PathBuf| match mount_of(mounts, &f) {
            Some(m) if m.disk => f.canonicalize().unwrap_or(f),
            _ => f,
        };
        folders.into_iter().map(real).collect()
    }

    /// The first 4 KiB of a file. The kernel sorts the default routes first, whatever the table holds.
    fn read_start(path: &str) -> String {
        use std::io::Read;
        let mut buf = [0; 4096];
        let n = std::fs::File::open(path).and_then(|mut f| f.read(&mut buf)).unwrap_or(0);
        String::from_utf8_lossy(&buf[..n]).into_owned()
    }

    /// The space of the file system `path` is on, named after where that is mounted.
    fn space(path: &Path, mount: &Path) -> Option<DiskSpace> {
        let st = rustix::fs::statvfs(path).ok().filter(|st| st.f_blocks > 0)?;
        // `f_bavail`: what is left for users, less than what is free where the file system keeps a reserve for root.
        Some(DiskSpace { mount: mount.display().to_string(), free: st.f_bavail * st.f_frsize, total: st.f_blocks * st.f_frsize })
    }

    /// `/proc/self/mountinfo`: `id parent major:minor root mount-point options [tags…] - type source options`.
    pub(super) fn parse_mounts(mountinfo: &str) -> Vec<Mount> {
        let entry = |line: &str| -> Option<Mount> {
            let (mount, fs) = line.split_once(" - ")?;
            let mut mount = mount.split(' ').skip(4);
            let (at, options) = (unescape(mount.next()?), mount.next()?);
            let mut fs = fs.split(' ');
            let (kind, source, fs_options) = (fs.next()?, unescape(fs.next()?), fs.next().unwrap_or_default());
            let read_only = options.split(',').chain(fs_options.split(',')).any(|o| o == "ro");
            // Devices, ZFS datasets, pooled disks, folders of a virtual machine's host, Windows drives under WSL.
            let disk = source.starts_with("/dev/") || matches!(kind, "zfs" | "fuse.mergerfs" | "virtiofs" | "9p" | "drvfs");
            Some(Mount { at: at.into(), source, disk: disk && !read_only })
        };
        mountinfo.lines().filter_map(entry).collect()
    }

    /// The kernel writes a space, tab, newline or backslash in a path as `\040`, `\011`, `\012`, `\134`.
    fn unescape(field: &str) -> String {
        let mut out = String::with_capacity(field.len());
        let mut rest = field;
        while let Some(i) = rest.find('\\') {
            out.push_str(&rest[..i]);
            match rest.get(i + 1..i + 4).and_then(|code| u8::from_str_radix(code, 8).ok()) {
                Some(c) if c.is_ascii() => {
                    out.push(char::from(c));
                    rest = &rest[i + 4..];
                }
                _ => {
                    out.push('\\');
                    rest = &rest[i + 1..];
                }
            }
        }
        out.push_str(rest);
        out
    }

    /// CPU time of all cores together, in clock ticks.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub(super) struct Cpu {
        pub busy: u64,
        pub total: u64,
    }

    /// `/proc/stat`'s first line: user nice system idle iowait irq softirq steal (guest time is
    /// already in user and nice).
    pub(super) fn cpu_time(stat: &str) -> Option<Cpu> {
        let v: Vec<u64> = stat.lines().next()?.strip_prefix("cpu ")?.split_whitespace().take(8).filter_map(|x| x.parse().ok()).collect();
        if v.len() < 4 {
            return None;
        }
        let total = v.iter().sum::<u64>();
        Some(Cpu { busy: total - v[3] - v.get(4).copied().unwrap_or(0), total })
    }

    impl Cpu {
        pub(super) fn busy_pct(self, before: Cpu) -> f32 {
            let total = self.total.saturating_sub(before.total);
            if total == 0 {
                return 0.0;
            }
            (self.busy.saturating_sub(before.busy) as f32 / total as f32 * 100.0).clamp(0.0, 100.0)
        }
    }

    impl Memory {
        /// `/proc/meminfo`.
        pub(super) fn parse(meminfo: &str) -> Self {
            let mut m = Self::default();
            for (name, value) in meminfo.lines().filter_map(|l| l.split_once(':')) {
                let field = match name {
                    "MemTotal" => &mut m.total,
                    "MemAvailable" => &mut m.available,
                    "SwapTotal" => &mut m.swap_total,
                    "SwapFree" => &mut m.swap_free,
                    _ => continue,
                };
                *field = value.trim().trim_end_matches("kB").trim_end().parse::<u64>().unwrap_or(0) * 1024;
            }
            m
        }
    }

    /// `/proc/pressure/io` and `…/memory`: percent of the last 10 s in which at least one process
    /// waited for a disk, or for memory (`some`; `full` is when nothing else ran meanwhile).
    pub(super) fn pressure(stalls: &str) -> Option<f32> {
        stalls.lines().find_map(|l| l.strip_prefix("some "))?.split(' ').find_map(|f| f.strip_prefix("avg10="))?.parse().ok()
    }

    /// Bytes received and sent.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub(super) struct Traffic {
        pub down: u64,
        pub up: u64,
    }

    impl Traffic {
        /// `None` when an interface was made anew in between: its counters start over.
        pub(super) fn per_second(&self, before: &Traffic, over: Duration) -> Option<Traffic> {
            let rate = |now: u64, before: u64| now.checked_sub(before).map(|b| (b as f64 / over.as_secs_f64().max(0.001)) as u64);
            Some(Traffic { down: rate(self.down, before.down)?, up: rate(self.up, before.up)? })
        }
    }

    /// The interfaces the default routes use: what leaves the host. Bridges, containers and tunnels
    /// pass the same bytes on, so adding every interface up would count them twice. Hosts without an
    /// IPv4 default route have an IPv6 one in `route6`, read only then.
    pub(super) fn uplinks(route: &str, route6: impl FnOnce() -> String) -> Vec<String> {
        // Iface Destination Gateway Flags RefCnt Use Metric Mask …
        let v4 = route.lines().filter_map(|l| {
            let f: Vec<&str> = l.split_whitespace().collect();
            (f.get(1) == Some(&"00000000") && f.get(7) == Some(&"00000000")).then(|| f[0].to_string())
        });
        let mut out: Vec<String> = v4.collect();
        if out.is_empty() {
            // destination prefix source prefix next-hop metric refcnt use flags iface; `lo` stands for "no route".
            let v6 = |l: &str| {
                let f: Vec<&str> = l.split_whitespace().collect();
                let default = f.len() == 10 && f[0].bytes().all(|b| b == b'0') && f[1] == "00" && f[9] != "lo";
                default.then(|| f[9].to_string())
            };
            out = route6().lines().filter_map(v6).collect();
        }
        out.sort();
        out.dedup();
        out
    }

    /// `/proc/net/dev`, `ifaces` added up; `None` when none of them is there.
    pub(super) fn traffic(dev: &str, ifaces: &[String]) -> Option<Traffic> {
        let mut out: Option<Traffic> = None;
        for (name, counts) in dev.lines().filter_map(|l| l.split_once(':')) {
            if !ifaces.iter().any(|i| i == name.trim()) {
                continue;
            }
            // Received: bytes packets errs drop fifo frame compressed multicast; then sent: bytes …
            let mut v = counts.split_whitespace().map(|x| x.parse::<u64>().unwrap_or(0));
            let (down, up) = (v.next()?, v.nth(7)?);
            let sum = out.get_or_insert(Traffic { down: 0, up: 0 });
            sum.down += down;
            sum.up += up;
        }
        out
    }

    /// The file with the CPU's own temperature in thousandths of a degree: of hwmon's sensors the
    /// one of a CPU driver, and of its readings the whole package's (AMD's `Tctl` is `Tdie` plus an
    /// offset on some models). Board sensors (`acpitz`) often report a constant.
    pub(super) fn cpu_sensor(hwmon: &Path) -> Option<PathBuf> {
        const DRIVERS: [&str; 5] = ["coretemp", "k10temp", "zenpower", "cpu_thermal", "soc_thermal"];
        const PACKAGE: [&str; 3] = ["Package id 0", "Tdie", "Tctl"];
        let chip = std::fs::read_dir(hwmon).ok()?.flatten().map(|e| e.path()).find(|p| DRIVERS.contains(&read(p.join("name")).trim()))?;
        // `temp<n>_label` names the reading in `temp<n>_input`; the package's are among the first.
        let labels: Vec<String> = (1..=4).map(|n| read(chip.join(format!("temp{n}_label")))).collect();
        let package = PACKAGE.iter().find_map(|want| labels.iter().position(|l| l.trim() == *want)).unwrap_or(0) + 1;
        Some(chip.join(format!("temp{package}_input"))).filter(|p| p.exists())
    }
}

#[cfg(not(target_os = "linux"))]
mod platform {
    use sysinfo::{CpuRefreshKind, Disk, DiskRefreshKind, Disks, MemoryRefreshKind, RefreshKind, System};

    use super::*;

    /// Temporary files are in the home folder or on the system's disk ([`Sampler::look`] adds them).
    pub(super) const FOLDERS: &[&str] = &[];

    /// The host's 1-minute load average (`HostHealth::load1`), on its own.
    pub fn load1() -> f32 {
        System::load_average().one as f32
    }

    /// The host's memory (`HostHealth`'s `mem_*` and `swap_*`), on its own.
    pub fn memory() -> Memory {
        let mut sys = System::new();
        sys.refresh_memory();
        Memory { total: sys.total_memory(), available: sys.available_memory(), swap_total: sys.total_swap(), swap_free: sys.free_swap(), waits: None }
    }

    pub(super) struct Host {
        sys: System,
        /// CPU usage has an interval to be measured over.
        started: bool,
        folders: Vec<PathBuf>,
    }

    impl Default for Host {
        fn default() -> Self {
            let what = RefreshKind::nothing().with_cpu(CpuRefreshKind::nothing().with_cpu_usage()).with_memory(MemoryRefreshKind::everything());
            Self { sys: System::new_with_specifics(what), started: false, folders: Vec::new() }
        }
    }

    impl Host {
        pub(super) fn look(&mut self, folders: Vec<PathBuf>) {
            // Where they are, not where a link to them is; Windows would spell the resolved path `\\?\C:\…`.
            self.folders = folders.into_iter().map(|f| if cfg!(windows) { f } else { f.canonicalize().unwrap_or(f) }).collect();
        }

        pub(super) fn restart(&mut self) {
            self.sys.refresh_cpu_usage();
            self.started = true;
        }

        pub(super) fn sample(&mut self) -> HostHealth {
            if !self.started {
                self.restart();
                std::thread::sleep(sysinfo::MINIMUM_CPU_UPDATE_INTERVAL.max(FIRST_INTERVAL));
            }
            self.sys.refresh_cpu_usage();
            self.sys.refresh_memory();
            let (home, disks) = self.disks();
            let swap = self.sys.total_swap();
            HostHealth {
                at: crate::util::now_ms(),
                cpu_pct: self.sys.global_cpu_usage().clamp(0.0, 100.0),
                cores: self.sys.cpus().len().max(1) as u32,
                load1: load1(),
                mem_used: self.sys.used_memory(),
                mem_total: self.sys.total_memory(),
                disk_free: home.free,
                disk_total: home.total,
                uptime_s: System::uptime(),
                disks,
                swap_used: (swap > 0).then(|| self.sys.used_swap()),
                swap_total: (swap > 0).then_some(swap),
                io_wait: None,
                net_down: None,
                net_up: None,
                cpu_temp: None,
                agents: Vec::new(),
            }
        }

        /// The home folder's space, and `HostHealth.disks`. sysinfo lists the disks attached to this
        /// host, neither network shares nor hidden system volumes.
        fn disks(&self) -> (DiskSpace, Vec<DiskSpace>) {
            let list = Disks::new_with_refreshed_list_specifics(DiskRefreshKind::nothing().with_storage());
            let mount = |d: &Disk| Mount { at: d.mount_point().into(), source: d.mount_point().display().to_string(), disk: !d.is_read_only() && d.total_space() > 0 };
            let mounts: Vec<Mount> = list.iter().map(mount).collect();
            let space = |m: &Mount| {
                let d = list.iter().find(|d| d.mount_point() == m.at);
                DiskSpace { mount: m.source.clone(), free: d.map_or(0, Disk::available_space), total: d.map_or(0, Disk::total_space) }
            };
            let home = mount_of(&mounts, &home_dir());
            let others = further(&mounts, home, &self.folders);
            let home = home.map_or_else(|| DiskSpace { mount: String::new(), free: 0, total: 0 }, space);
            let disks = spaces(&home, others.into_iter().map(space));
            (home, disks)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const GB: u64 = 1 << 30;

    fn disk(mount: &str, free: u64, total: u64) -> DiskSpace {
        DiskSpace { mount: mount.into(), free, total }
    }

    #[test]
    fn samples_are_sane() {
        let mut s = Sampler::default();
        assert!(s.look_due());
        s.look(&[]);
        assert!(!s.look_due());
        // The first sample waits for an interval, the next one measures since that.
        for h in [s.sample(), s.sample()] {
            assert!(h.cores >= 1 && h.mem_total > 0 && h.mem_used <= h.mem_total);
            assert!(h.disk_total >= h.disk_free && h.cpu_pct >= 0.0 && h.cpu_pct <= 100.0);
            assert!(h.uptime_s > 0);
            assert!(h.disks.is_empty() || (h.disks.len() > 1 && h.disks[0].total == h.disk_total), "{:?}", h.disks);
            assert_eq!(h.swap_used.is_some(), h.swap_total.is_some_and(|t| t > 0));
            assert!(h.io_wait.is_none_or(|w| (0.0..=100.0).contains(&w)));
        }
    }

    #[test]
    fn one_space_under_two_names_counts_once() {
        let home = disk("/home", 40 * GB, 200 * GB);
        assert_eq!(spaces(&home, std::iter::empty()), vec![], "only the home folder's");
        // A bind mount or an APFS volume, a moment later; a dataset of the same ZFS pool.
        let bind = disk("/srv", 40 * GB - (3 << 20), 200 * GB);
        let dataset = disk("/tank/work", 40 * GB, 90 * GB);
        assert_eq!(spaces(&home, [bind.clone(), dataset.clone()].into_iter()), vec![]);
        let data = disk("/data", 10 * GB, 200 * GB);
        assert_eq!(spaces(&home, [bind, data.clone(), dataset, data.clone()].into_iter()), vec![home, data]);
        // Two disks of different sizes that are both full stay two.
        let (root, var) = (disk("/", 0, 50 * GB), disk("/var", 4 << 20, 20 * GB));
        assert_eq!(spaces(&root, std::iter::once(var.clone())), vec![root.clone(), var]);
    }

    #[cfg(target_os = "linux")]
    mod linux {
        use super::super::platform::*;
        use super::*;

        fn at(mounts: &[&Mount]) -> Vec<String> {
            mounts.iter().map(|m| m.at.display().to_string()).collect()
        }

        fn found(mountinfo: &str, home: &str, folders: &[&str]) -> Vec<String> {
            let mounts = parse_mounts(mountinfo);
            let folders: Vec<PathBuf> = folders.iter().map(PathBuf::from).collect();
            at(&further(&mounts, mount_of(&mounts, Path::new(home)), &folders))
        }

        /// A server: system, home and a data disk apart, `/srv` a bind mount of the data disk, a
        /// btrfs disk with two subvolumes, a snap, Docker's overlays, an NFS share, a DVD.
        const SERVER: &str = "\
22 1 8:2 / / rw,relatime shared:1 - ext4 /dev/sda2 rw,errors=remount-ro
23 22 0:21 / /proc rw,nosuid,nodev,noexec,relatime shared:12 - proc proc rw
24 22 0:5 / /dev rw,nosuid,relatime shared:2 - devtmpfs udev rw,size=16331832k
25 22 0:24 / /run rw,nosuid,nodev,noexec,relatime shared:5 - tmpfs tmpfs rw,size=3276820k,mode=755
26 22 8:3 / /home rw,relatime shared:28 - xfs /dev/sda3 rw,attr2,inode64
27 22 8:17 / /data rw,relatime shared:30 - ext4 /dev/sdb1 rw
28 22 8:17 /srv /srv rw,relatime shared:30 - ext4 /dev/sdb1 rw
29 22 0:45 / /tmp rw,nosuid,nodev shared:31 - tmpfs tmpfs rw
30 22 7:0 / /snap/core22/1380 ro,nodev,relatime shared:32 - squashfs /dev/loop0 ro,errors=continue
31 22 0:50 / /var/lib/docker/overlay2/5f/merged rw,relatime shared:33 - overlay overlay rw,lowerdir=/x,upperdir=/y
32 22 0:51 / /mnt/nas rw,relatime shared:34 - nfs4 nas.lan:/export rw,vers=4.2,hard
33 22 0:52 /@work /work rw,relatime shared:35 - btrfs /dev/sdc1 rw,ssd,subvolid=256,subvol=/@work
34 22 0:52 /@scratch /scratch\\040disk rw,relatime shared:36 - btrfs /dev/sdc1 rw,ssd,subvolid=257
35 22 11:0 / /media/dvd rw,relatime shared:37 - udf /dev/sr0 ro
36 22 8:49 / /mnt/readonly ro,relatime shared:38 - ext4 /dev/sdd1 rw
";

        #[test]
        fn the_disks_the_agents_use_besides_the_homes() {
            let own = ["/", "/var", "/var/lib/docker", "/tmp"];
            // Everything of the host's own is on `/`; the home folder is apart from it.
            assert_eq!(found(SERVER, "/home/ada", &own), ["/"]);
            assert_eq!(found(SERVER, "/root", &own), [""; 0], "home on the system's disk");
            // Work folders on the data disk (once, whichever of its mounts), on btrfs, under a name with a space.
            let work = ["/", "/srv/www", "/data/repos/app", "/home/ada/app", "/scratch disk/x", "/work/y"];
            assert_eq!(found(SERVER, "/home/ada", &work), ["/", "/data", "/scratch disk"]);
            // Not a disk, nothing to fill, or a server that may be gone.
            let not = ["/tmp/x", "/run/user/1000", "/snap/core22/1380/usr", "/var/lib/docker/overlay2/5f/merged/app", "/mnt/nas/repos", "/media/dvd", "/mnt/readonly/x"];
            assert_eq!(found(SERVER, "/root", &not), [""; 0]);
            // A folder whose name only starts like a mount point is not on it.
            assert_eq!(found(SERVER, "/root", &["/database", "/homework"]), [""; 0]);
        }

        #[test]
        fn a_linked_work_folder_counts_for_the_disk_it_is_on() {
            let td = tempfile::tempdir().unwrap();
            let td = td.path().canonicalize().unwrap();
            std::fs::create_dir_all(td.join("data/repo")).unwrap();
            std::os::unix::fs::symlink(td.join("data"), td.join("work")).unwrap();
            let mounts = parse_mounts(&format!("22 1 8:2 / / rw - ext4 /dev/sda2 rw\n23 22 8:17 / {}/data rw - ext4 /dev/sdb1 rw\n", td.display()));
            let folders = resolved(&mounts, vec![td.join("work/repo"), td.join("gone")]);
            assert_eq!(folders, [td.join("data/repo"), td.join("gone")]);
            assert_eq!(at(&further(&mounts, mount_of(&mounts, Path::new("/")), &folders)), [td.join("data").display().to_string()]);
        }

        #[test]
        fn mounts_of_containers_pools_and_wsl() {
            // In a container: the work folder is a volume from outside, `/` an overlay.
            let container = "\
1501 1398 0:171 / / rw,relatime - overlay overlay rw,lowerdir=/l,upperdir=/u
1510 1501 8:1 /var/lib/docker/containers/ab/hosts /etc/hosts rw,relatime - ext4 /dev/sda1 rw
1511 1501 8:1 /srv/app /workspace rw,relatime - ext4 /dev/sda1 rw
";
            assert_eq!(found(container, "/root", &["/", "/workspace/api"]), ["/workspace"]);
            // The later mount hides the one below it.
            let twice = "\
22 1 8:2 / / rw - ext4 /dev/sda2 rw
23 22 8:17 / /data rw - ext4 /dev/sdb1 rw
24 23 0:60 / /data rw - tmpfs tmpfs rw
";
            assert_eq!(found(twice, "/root", &["/data/x"]), [""; 0]);
            // Datasets are disks of their own (their spaces tell whether they share a pool).
            let zfs = "\
22 1 0:25 / / rw - zfs rpool/ROOT/debian rw,xattr
23 22 0:26 / /root rw - zfs rpool/USERDATA/root rw,xattr
24 22 0:27 / /tank/work rw - zfs tank/work rw,xattr
";
            assert_eq!(found(zfs, "/root", &["/", "/tank/work/app"]), ["/", "/tank/work"]);
            // WSL: the Windows drives, C: marked for the look-up, the read-only tools share left out.
            let wsl = "\
60 1 8:32 / / rw,relatime - ext4 /dev/sdc rw,discard
75 60 0:42 / /usr/lib/wsl/drivers ro,nosuid,nodev,noatime - 9p drivers ro,dirsync,aname=drivers
90 60 0:63 / /mnt/c rw,noatime - 9p C:\\134 rw,dirsync,aname=drvfs;path=C:\\134;uid=1000
91 60 0:64 / /mnt/d rw,noatime - 9p D:\\134 rw,dirsync,aname=drvfs;path=D:\\134;uid=1000
";
            let drives: Vec<(PathBuf, String)> = parse_mounts(wsl).into_iter().filter(|m| m.source.contains(':')).map(|m| (m.at, m.source)).collect();
            assert_eq!(drives, [("/mnt/c".into(), "C:\\".into()), ("/mnt/d".into(), "D:\\".into())]);
            assert_eq!(found(wsl, "/home/ada", &["/", "/mnt/d/work", "/usr/lib/wsl/drivers/x"]), ["/mnt/d"]);
        }

        #[test]
        fn cpu_and_memory() {
            let before = cpu_time("cpu  100 0 50 800 50 0 0 0 7 0\ncpu0 1 2 3 4\n").unwrap();
            assert_eq!(before, Cpu { busy: 150, total: 1000 });
            let now = cpu_time("cpu  160 0 80 890 70 0 0 0 9 0\n").unwrap();
            assert_eq!(now.busy_pct(before), 45.0);
            assert_eq!(now.busy_pct(now), 0.0, "no time passed");
            assert_eq!(cpu_time("intr 1 2 3"), None);

            let m = Memory::parse("MemTotal:       1000 kB\nMemFree:  10 kB\nMemAvailable:    250 kB\nSwapCached: 1 kB\nSwapTotal:   80 kB\nSwapFree:      60 kB\nHugePages_Total:       0\n");
            assert_eq!(m, Memory { total: 1000 * 1024, available: 250 * 1024, swap_total: 80 * 1024, swap_free: 60 * 1024, waits: None });
            assert_eq!(Memory::parse(""), Memory::default());
        }

        #[test]
        fn zfs_gives_its_cache_back_down_to_its_least() {
            let stats = "13 1 0x01 147 39984 5265383 88\nname                            type data\nhits                            4    88\nc                               4    900\nc_min                           4    200\nc_max                           4    1000\nsize                            4    950\n";
            assert_eq!(zfs_cache(stats), 750);
            assert_eq!(zfs_cache(""), 0, "no ZFS");
        }

        #[test]
        fn waits_for_a_disk() {
            let io = "some avg10=12.53 avg60=1.00 avg300=1.99 total=4354558409\nfull avg10=9.89 avg60=0.57 avg300=1.64 total=3495680623\n";
            assert_eq!(pressure(io), Some(12.53));
            // Kernels without pressure accounting have no such file, or one that can't be read.
            assert_eq!(pressure(""), None);
        }

        const ROUTE: &str = "\
Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT
eth0\t00000000\t010CA8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0
wlan0\t00000000\t010CA8C0\t0003\t0\t0\t600\t00000000\t0\t0\t0
tun0\t00000000\t00000000\t0001\t0\t0\t0\t00000080\t0\t0\t0
docker0\t000011AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0
eth0\t000CA8C0\t00000000\t0001\t0\t0\t0\t00FFFFFF\t0\t0\t0
";
        const ROUTE6: &str = "\
fd7a115ca1e000000000000000000000 30 00000000000000000000000000000000 00 00000000000000000000000000000000 00000400 00000001 00000000 00000001 tailscale0
00000000000000000000000000000000 00 00000000000000000000000000000000 00 fe800000000000000000000000000001 00000400 00000001 00000000 00000003 ens3
00000000000000000000000000000000 00 00000000000000000000000000000000 00 00000000000000000000000000000000 ffffffff 00000001 00000000 00200200       lo
";
        const DEV: &str = "\
Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 37539669054 8252955    0    0    0     0          0         0 37539669054 8252955    0    0    0     0       0          0
  eth0: 47008803591 14090517    0 1308    0     0          0         0 6876559851 11309235    0    0    0     0       0          0
 wlan0:     100       1    0    0    0     0          0         0       49       1    0    0    0     0       0          0
docker0: 183339389 1109706    0    0    0     0          0         0 8346147817 1352121    0    9    0     0       0          0
";

        #[test]
        fn traffic_that_leaves_the_host() {
            // `tun0` has half of all addresses (a /1 route), not the default route.
            assert_eq!(uplinks(ROUTE, || panic!("IPv4 has one")), ["eth0", "wlan0"]);
            let v6_only = uplinks("Iface\tDestination\n", || ROUTE6.into());
            assert_eq!(v6_only, ["ens3"]);
            assert_eq!(uplinks("", String::new), [""; 0], "no network");

            let before = traffic(DEV, &["eth0".into(), "wlan0".into()]).unwrap();
            assert_eq!(before, Traffic { down: 47008803691, up: 6876559900 });
            assert_eq!(traffic(DEV, &["ens3".into()]), None);
            let now = Traffic { down: before.down + 10_000, up: before.up + 500 };
            assert_eq!(now.per_second(&before, Duration::from_secs(5)), Some(Traffic { down: 2000, up: 100 }));
            assert_eq!(before.per_second(&now, Duration::from_secs(5)), None, "the interface was made anew");
        }

        #[test]
        fn the_cpus_own_sensor() {
            let td = tempfile::tempdir().unwrap();
            let chip = |dir: &str, files: &[(&str, &str)]| {
                std::fs::create_dir_all(td.path().join(dir)).unwrap();
                for (name, text) in files {
                    std::fs::write(td.path().join(dir).join(name), format!("{text}\n")).unwrap();
                }
            };
            chip("hwmon0", &[("name", "acpitz"), ("temp1_input", "16800")]);
            chip("hwmon1", &[("name", "nvme"), ("temp1_input", "38850"), ("temp1_label", "Composite")]);
            assert_eq!(cpu_sensor(td.path()), None, "a board's and a disk's say nothing about the CPU");
            chip("hwmon5", &[("name", "k10temp"), ("temp1_input", "86625"), ("temp1_label", "Tctl"), ("temp3_input", "83000"), ("temp3_label", "Tccd1")]);
            assert_eq!(cpu_sensor(td.path()), Some(td.path().join("hwmon5/temp1_input")));
            chip("hwmon5", &[("temp2_input", "59625"), ("temp2_label", "Tdie")]);
            assert_eq!(cpu_sensor(td.path()), Some(td.path().join("hwmon5/temp2_input")), "without AMD's offset");
            // A Raspberry Pi's has one reading and no label.
            chip("hwmon5", &[("name", "cpu_thermal")]);
            for n in 1..4 {
                let _ = std::fs::remove_file(td.path().join(format!("hwmon5/temp{n}_label")));
            }
            assert_eq!(cpu_sensor(td.path()), Some(td.path().join("hwmon5/temp1_input")));
            assert_eq!(cpu_sensor(&td.path().join("none")), None);
        }

        /// `cargo test -p tf-hostd --lib -- ops::health::tests::linux::sample_cost --ignored --nocapture`
        #[test]
        #[ignore = "prints what a sample costs here"]
        fn sample_cost() {
            let mut s = Sampler::default();
            let work: Vec<String> = (0..50).map(|n| format!("/root/work/repo-{n}")).collect();
            let looks = Instant::now();
            for _ in 0..100 {
                s.look(&work);
            }
            println!("look: {:?}", looks.elapsed() / 100);
            s.restart();
            let samples = Instant::now();
            for _ in 0..1000 {
                s.sample();
            }
            println!("sample: {:?}", samples.elapsed() / 1000);
            println!("{:#?}", s.sample());
        }
    }
}
