//! The planner and the applier against a recording [`System`]: no test changes a real unit or
//! process (the trampoline's own tests in `work.rs` start throwaway shells).

use std::sync::Mutex;

use super::memory::{Floor, Memory};
use super::*;

fn unit(manager: Manager, cgroup: &str) -> Unit {
    let name = cgroup.rsplit('/').next().unwrap().to_string();
    Unit { manager, name, cgroup: cgroup.into() }
}

fn proc_in(pid: u32, manager: Manager, cgroup: &str, weights: bool) -> Proc {
    Proc { pid, unit: Some(unit(manager, cgroup)), weights, autogroup: false }
}

const OWN: &str = "/system.slice/teleflock-hostd-4809-1794591303200.scope";

/// This very host: Debian with systemd and cgroup v2 CPU control, tf-hostd as root in its scope,
/// sshd and tailscaled as services.
fn cgroup_root_host() -> Facts {
    Facts {
        os: Os::Linux,
        privileged: true,
        own: proc_in(4833, Manager::System, OWN, true),
        herdr_in_own_cgroup: false,
        services: vec![
            (Target::Ssh, vec![proc_in(109, Manager::System, "/system.slice/ssh.service", true)]),
            (Target::Tailscale, vec![proc_in(93, Manager::System, "/system.slice/tailscaled.service", true)]),
        ],
    }
}

/// A host without cgroup CPU control (or without systemd): nice values compete, in autogroups.
fn nice_host(privileged: bool) -> Facts {
    let p = |pid| Proc { pid, unit: None, weights: false, autogroup: true };
    Facts { os: Os::Linux, privileged, own: p(500), herdr_in_own_cgroup: false, services: vec![(Target::Ssh, vec![p(109)]), (Target::Tailscale, vec![p(93)])] }
}

const MIB: u64 = 1 << 20;
const GIB: u64 = 1 << 30;

/// The memory floors of a host made up here, by cgroup; units that are not listed have no memory
/// controller.
#[derive(Default)]
struct Floors {
    memory: Memory,
    floors: Mutex<BTreeMap<String, Floor>>,
}

impl Floors {
    fn new(total: u64, units: &[(&str, u64)]) -> Floors {
        let floors = units.iter().map(|(cgroup, now)| (cgroup.to_string(), Floor { now: *now, before: None })).collect();
        Floors { memory: Memory { total, floors: true }, floors: Mutex::new(floors) }
    }

    fn get(&self, unit: &Unit) -> Option<Floor> {
        self.floors.lock().unwrap().get(&unit.cgroup).copied()
    }

    fn inside(&self, slice: &Unit) -> Vec<Floor> {
        let floors = self.floors.lock().unwrap();
        floors.iter().filter(|(cgroup, f)| f.now > 0 && cgroup.rsplit_once('/').is_some_and(|(above, _)| above == slice.cgroup)).map(|(_, f)| *f).collect()
    }

    /// The call as recorded: `floor system.slice 1024 MiB`.
    fn set(&self, unit: &Unit, floor: Floor) -> String {
        self.floors.lock().unwrap().insert(unit.cgroup.clone(), floor);
        format!("floor {} {} MiB", unit.name, floor.now / MIB)
    }
}

/// Records every call; answers from what the test set.
struct Recorder {
    facts: Mutex<Facts>,
    floors: Floors,
    probe_ok: Mutex<bool>,
    /// pids (nice, class) and unit names (weights) that are refused.
    denied: Vec<String>,
    calls: Mutex<Vec<String>>,
    seen: Mutex<Vec<Services>>,
}

impl Recorder {
    fn new(facts: Facts) -> Recorder {
        Recorder {
            facts: Mutex::new(facts),
            floors: Floors::default(),
            probe_ok: Mutex::new(true),
            denied: Vec::new(),
            calls: Mutex::new(Vec::new()),
            seen: Mutex::new(Vec::new()),
        }
    }

    fn denying(mut self, what: &[&str]) -> Recorder {
        self.denied = what.iter().map(|s| s.to_string()).collect();
        self
    }

    fn calls(&self) -> Vec<String> {
        std::mem::take(&mut *self.calls.lock().unwrap())
    }

    fn call(&self, line: String, key: &str) -> Result<(), Fail> {
        self.calls.lock().unwrap().push(line);
        if self.denied.iter().any(|d| d == key) { Err(Fail::Denied) } else { Ok(()) }
    }
}

impl System for Recorder {
    fn observe(&self, services: &Services) -> Facts {
        self.seen.lock().unwrap().push(services.clone());
        let mut facts = self.facts.lock().unwrap().clone();
        // Only what this home may touch is looked for.
        if *services == Services::Untouched {
            facts.services.clear();
        }
        facts
    }

    fn probe(&self, manager: Manager) -> bool {
        self.calls.lock().unwrap().push(format!("probe {manager:?}"));
        *self.probe_ok.lock().unwrap()
    }

    fn raise_weights(&self, unit: &Unit) -> Result<Replaced, Fail> {
        self.call(format!("weights {}", unit.name), &unit.name).map(|()| Replaced { cpu: Some(100), io: Some(100) })
    }

    fn restore_weights(&self, unit: &Unit, replaced: &Replaced) -> Result<(), Fail> {
        self.call(format!("restore {} cpu {:?} io {:?}", unit.name, replaced.cpu, replaced.io), &unit.name)
    }

    fn renice(&self, pid: u32, autogroup: bool) -> Result<(), Fail> {
        self.call(format!("nice {pid}{}", if autogroup { " +autogroup" } else { "" }), &pid.to_string())
    }

    fn raise_class(&self, pid: u32) -> Result<(), Fail> {
        self.call(format!("class {pid}"), &pid.to_string())
    }

    fn place(&self, manager: Manager, unit: &str, _description: &str, pid: u32) -> Result<(), Fail> {
        self.calls.lock().unwrap().push(format!("place {pid} {manager:?} {unit}"));
        Ok(())
    }

    fn memory(&self) -> Memory {
        self.floors.memory
    }

    fn floor(&self, unit: &Unit) -> Option<Floor> {
        self.floors.get(unit)
    }

    fn floors_in(&self, slice: &Unit) -> Vec<Floor> {
        self.floors.inside(slice)
    }

    fn set_floor(&self, unit: &Unit, floor: Floor) -> Result<(), Fail> {
        let line = self.floors.set(unit, floor);
        self.call(line, &unit.name)
    }
}

fn run(sys: &Recorder, services: &Services, state: &mut State) -> (Outcome, PriorityStatus) {
    let (facts, _, outcome) = check(sys, services, state, Instant::now(), false);
    let status = status(&outcome, facts.os, 1);
    (outcome, status)
}

fn labels(s: &PriorityStatus) -> Vec<&str> {
    s.raised.iter().map(String::as_str).collect()
}

#[test]
fn with_cgroup_weights_root_raises_its_scope_ssh_and_tailscale_units() {
    let sys = Recorder::new(cgroup_root_host());
    let mut state = State::default();
    let (o, s) = run(&sys, &Services::Discover, &mut state);
    assert_eq!(
        sys.calls(),
        ["probe System", "weights teleflock-hostd-4809-1794591303200.scope", "weights ssh.service", "weights tailscaled.service"],
        "the unit weights alone: nice values do not compete across cgroups"
    );
    assert_eq!(labels(&s), ["TeleFlock", "SSH server", "Tailscale"]);
    assert_eq!(s.note, None);
    assert_eq!(o.own_unit.as_ref().map(|u| u.name.as_str()), Some("teleflock-hostd-4809-1794591303200.scope"), "forwarded commands move out of it");
}

#[test]
fn a_failed_scope_probe_leaves_teleflocks_unit_alone() {
    let sys = Recorder::new(cgroup_root_host());
    *sys.probe_ok.lock().unwrap() = false;
    let (o, s) = run(&sys, &Services::Discover, &mut State::default());
    assert_eq!(sys.calls(), ["probe System", "weights ssh.service", "weights tailscaled.service"], "the services still go up");
    assert_eq!(labels(&s), ["SSH server", "Tailscale"]);
    assert_eq!(o.own_unit, None, "forwarded commands start as always");
    assert_eq!(s.note.as_deref(), Some("TeleFlock stays at normal priority: systemd could not give the commands it starts a scope of their own"));
}

#[test]
fn a_successful_probe_counts_for_an_hour_and_a_failed_move_probes_again() {
    let sys = Recorder::new(cgroup_root_host());
    let mut state = State::default();
    let t0 = Instant::now();
    check(&sys, &Services::Untouched, &mut state, t0, false);
    check(&sys, &Services::Untouched, &mut state, t0 + Duration::from_secs(10 * 60), false);
    let probes = |calls: Vec<String>| calls.iter().filter(|c| c.starts_with("probe")).count();
    assert_eq!(probes(sys.calls()), 1, "a fresh probe is reused");
    check(&sys, &Services::Untouched, &mut state, t0 + Duration::from_secs(11 * 60), true);
    assert_eq!(probes(sys.calls()), 1, "after a failed move");
    check(&sys, &Services::Untouched, &mut state, t0 + Duration::from_secs(80 * 60), false);
    assert_eq!(probes(sys.calls()), 1, "an hour later");
    // A failed probe is redone at every check.
    *sys.probe_ok.lock().unwrap() = false;
    check(&sys, &Services::Untouched, &mut state, t0 + Duration::from_secs(150 * 60), false);
    check(&sys, &Services::Untouched, &mut state, t0 + Duration::from_secs(151 * 60), false);
    assert_eq!(probes(sys.calls()), 2);
}

#[test]
fn a_probe_that_starts_failing_puts_teleflocks_weights_back() {
    let sys = Recorder::new(cgroup_root_host());
    let mut state = State::default();
    let t0 = Instant::now();
    let (_, _, o) = check(&sys, &Services::Untouched, &mut state, t0, false);
    assert!(o.own_unit.is_some());
    *sys.probe_ok.lock().unwrap() = false;
    let (_, _, o) = check(&sys, &Services::Untouched, &mut state, t0 + Duration::from_secs(60), true);
    assert_eq!(sys.calls(), ["probe System", "weights teleflock-hostd-4809-1794591303200.scope", "probe System", "restore teleflock-hostd-4809-1794591303200.scope cpu Some(100) io Some(100)"]);
    assert_eq!(o.own_unit, None);
    assert!(!o.raised.contains(&Target::TeleFlock));
}

#[test]
fn a_herdr_server_in_teleflocks_own_cgroup_gets_nice_instead_of_weights() {
    let sys = Recorder::new(cgroup_root_host());
    let mut state = State::default();
    let (o, _) = run(&sys, &Services::Untouched, &mut state);
    assert!(o.own_unit.is_some());
    sys.calls();
    // herdr started directly (its scope failed): raising tf-hostd's unit would raise every agent.
    sys.facts.lock().unwrap().herdr_in_own_cgroup = true;
    let (o, s) = run(&sys, &Services::Untouched, &mut state);
    assert_eq!(sys.calls(), ["restore teleflock-hostd-4809-1794591303200.scope cpu Some(100) io Some(100)", "nice 4833"], "no probe: the unit is not raised");
    assert_eq!((o.own_unit, labels(&s)), (None, vec!["TeleFlock"]), "nice competes inside the shared cgroup");
    // Raised again later: what the first raise replaced is what goes back.
    sys.facts.lock().unwrap().herdr_in_own_cgroup = false;
    run(&sys, &Services::Untouched, &mut state);
    assert_eq!(sys.calls(), ["weights teleflock-hostd-4809-1794591303200.scope"], "the probe from before still counts");
}

#[test]
fn without_cgroup_weights_root_renices_every_process_and_its_autogroup() {
    let sys = Recorder::new(nice_host(true));
    let (_, s) = run(&sys, &Services::Discover, &mut State::default());
    assert_eq!(sys.calls(), ["nice 500 +autogroup", "nice 109 +autogroup", "nice 93 +autogroup"]);
    assert_eq!(labels(&s), ["TeleFlock", "SSH server", "Tailscale"]);
}

#[test]
fn without_root_only_teleflock_itself_is_tried() {
    let sys = Recorder::new(nice_host(false)).denying(&["500"]);
    let (_, s) = run(&sys, &Services::Discover, &mut State::default());
    assert_eq!(sys.calls(), ["nice 500 +autogroup"], "system services are never tried without root");
    assert!(s.raised.is_empty());
    assert_eq!(s.note.as_deref(), Some("needs root to raise TeleFlock, the SSH server and Tailscale"));
}

#[test]
fn a_user_raises_its_own_scope_in_its_user_manager_and_not_the_services() {
    let mut facts = cgroup_root_host();
    facts.privileged = false;
    facts.own = proc_in(4833, Manager::User, "/user.slice/user-1000.slice/user@1000.service/app.slice/teleflock-hostd-1-2.scope", true);
    let sys = Recorder::new(facts);
    let (_, s) = run(&sys, &Services::Discover, &mut State::default());
    assert_eq!(sys.calls(), ["probe User", "weights teleflock-hostd-1-2.scope"]);
    assert_eq!(labels(&s), ["TeleFlock"]);
    assert_eq!(s.note.as_deref(), Some("needs root to raise the SSH server and Tailscale"));
}

#[test]
fn a_daemon_outside_its_own_scope_never_weighs_the_unit_it_is_in() {
    // Started by hand in a login session: that scope holds whatever the login runs.
    let mut facts = cgroup_root_host();
    facts.own = proc_in(4833, Manager::System, "/user.slice/user-0.slice/session-c11.scope", true);
    facts.services.clear();
    let sys = Recorder::new(facts);
    run(&sys, &Services::Discover, &mut State::default());
    assert_eq!(sys.calls(), ["nice 4833"]);
}

#[test]
fn services_outside_a_service_unit_are_reniced_never_weighed() {
    let mut facts = cgroup_root_host();
    facts.services = vec![
        (Target::Ssh, vec![proc_in(300, Manager::System, "/user.slice/user-0.slice/session-3.scope", true)]),
        (Target::Tailscale, vec![proc_in(301, Manager::System, "/init.scope", true)]),
    ];
    let sys = Recorder::new(facts);
    run(&sys, &Services::Discover, &mut State::default());
    assert_eq!(sys.calls()[2..], ["nice 300", "nice 301"]);
    // An sshd an agent started in a pane, gone to init as its parent: weighing its unit would
    // raise every agent of that herdr server.
    let mut facts = cgroup_root_host();
    facts.services = vec![(Target::Ssh, vec![proc_in(302, Manager::System, "/system.slice/teleflock-herdr-default-1-2.scope", true)])];
    let sys = Recorder::new(facts);
    run(&sys, &Services::Discover, &mut State::default());
    assert_eq!(sys.calls()[2..], ["nice 302"]);
}

#[test]
fn services_that_do_not_run_are_not_mentioned() {
    let mut facts = cgroup_root_host();
    facts.services = vec![(Target::Ssh, vec![proc_in(109, Manager::System, "/system.slice/ssh.service", true)]), (Target::Tailscale, vec![])];
    let sys = Recorder::new(facts);
    let (_, s) = run(&sys, &Services::Discover, &mut State::default());
    assert_eq!(labels(&s), ["TeleFlock", "SSH server"]);
    assert_eq!(s.note, None);
    // Not running and not root: nothing to say about them either.
    let mut facts = nice_host(false);
    facts.services = vec![(Target::Ssh, vec![]), (Target::Tailscale, vec![])];
    let (_, s) = run(&Recorder::new(facts), &Services::Discover, &mut State::default());
    assert_eq!((labels(&s), s.note.as_deref()), (vec!["TeleFlock"], None));
}

#[test]
fn only_the_real_home_touches_the_services_unless_a_lab_names_stand_ins() {
    assert_eq!(Services::from_env(true, None), Services::Discover);
    assert_eq!(Services::from_env(false, None), Services::Untouched, "a lab adjusts only itself");
    assert_eq!(Services::from_env(false, Some("")), Services::Untouched);
    assert_eq!(Services::from_env(true, Some("none")), Services::Untouched, "the real home can opt out");
    assert_eq!(
        Services::from_env(false, Some(" ssh=tf-lab-prio-ssh.scope, tailscale=tf-lab-prio-ts.service, bogus, x=y ")),
        Services::StandIns(vec![(Target::Ssh, "tf-lab-prio-ssh.scope".into()), (Target::Tailscale, "tf-lab-prio-ts.service".into())])
    );
    let sys = Recorder::new(cgroup_root_host());
    let (_, s) = run(&sys, &Services::Untouched, &mut State::default());
    assert_eq!(sys.calls(), ["probe System", "weights teleflock-hostd-4809-1794591303200.scope"]);
    assert_eq!(*sys.seen.lock().unwrap(), [Services::Untouched], "the lab never even looks for the services");
    assert_eq!(labels(&s), ["TeleFlock"]);
}

#[test]
fn a_stand_in_unit_is_weighed_like_the_service() {
    let mut facts = cgroup_root_host();
    facts.services = vec![(Target::Ssh, vec![proc_in(700, Manager::System, "/system.slice/tf-lab-prio-ssh.service", true)])];
    let sys = Recorder::new(facts);
    run(&sys, &Services::StandIns(vec![(Target::Ssh, "tf-lab-prio-ssh.service".into())]), &mut State::default());
    assert_eq!(sys.calls()[2..], ["weights tf-lab-prio-ssh.service"]);
}

#[test]
fn windows_raises_classes_and_names_administrator_rights() {
    let p = Proc::plain;
    let facts = Facts { os: Os::Windows, privileged: false, own: p(10), herdr_in_own_cgroup: false, services: vec![(Target::Ssh, vec![p(20), p(21)]), (Target::Tailscale, vec![p(30)])] };
    let sys = Recorder::new(facts.clone());
    let (_, s) = run(&sys, &Services::Discover, &mut State::default());
    assert_eq!(sys.calls(), ["class 10"]);
    assert_eq!(labels(&s), ["TeleFlock"]);
    assert_eq!(s.note.as_deref(), Some("needs administrator rights to raise the SSH server and Tailscale"));
    // Elevated: every process; one refused sshd (another session's) leaves the SSH server raised.
    let sys = Recorder::new(Facts { privileged: true, ..facts }).denying(&["21"]);
    let (_, s) = run(&sys, &Services::Discover, &mut State::default());
    assert_eq!(sys.calls(), ["class 10", "class 20", "class 21", "class 30"]);
    assert_eq!((labels(&s), s.note.as_deref()), (vec!["TeleFlock", "SSH server", "Tailscale"], None));
}

#[test]
fn a_refusal_as_root_is_the_systems_not_a_missing_right() {
    // A container without CAP_SYS_NICE refuses root too.
    let sys = Recorder::new(nice_host(true)).denying(&["500", "109", "93"]);
    let (_, s) = run(&sys, &Services::Discover, &mut State::default());
    assert!(s.raised.is_empty());
    assert_eq!(s.note.as_deref(), Some("could not raise TeleFlock, the SSH server and Tailscale: the system does not permit it"));
}

#[test]
fn macos_renices_as_root() {
    let p = Proc::plain;
    let facts = Facts { os: Os::Macos, privileged: true, own: p(10), herdr_in_own_cgroup: false, services: vec![(Target::Ssh, vec![p(20)]), (Target::Tailscale, vec![])] };
    let sys = Recorder::new(facts);
    let (_, s) = run(&sys, &Services::Discover, &mut State::default());
    assert_eq!(sys.calls(), ["nice 10", "nice 20"]);
    assert_eq!(labels(&s), ["TeleFlock", "SSH server"]);
}

#[test]
fn errors_and_vanished_processes() {
    struct Failing;
    impl System for Failing {
        fn observe(&self, _: &Services) -> Facts {
            nice_host(true)
        }
        fn probe(&self, _: Manager) -> bool {
            false
        }
        fn raise_weights(&self, _: &Unit) -> Result<Replaced, Fail> {
            unreachable!()
        }
        fn restore_weights(&self, _: &Unit, _: &Replaced) -> Result<(), Fail> {
            unreachable!()
        }
        fn renice(&self, pid: u32, _: bool) -> Result<(), Fail> {
            match pid {
                109 => Err(Fail::Gone),
                93 => Err(Fail::Other("setpriority: I/O error\nmore".into())),
                _ => Ok(()),
            }
        }
        fn raise_class(&self, _: u32) -> Result<(), Fail> {
            unreachable!()
        }
        fn place(&self, _: Manager, _: &str, _: &str, _: u32) -> Result<(), Fail> {
            unreachable!()
        }
    }
    let (_, _, o) = check(&Failing, &Services::Discover, &mut State::default(), Instant::now(), false);
    let s = status(&o, Os::Linux, 7);
    assert_eq!(labels(&s), ["TeleFlock"], "sshd restarting right now: found again at the next check");
    assert_eq!(s.note.as_deref(), Some("could not raise Tailscale: setpriority: I/O error"));
    assert_eq!(s.checked_at, 7);
}

#[test]
fn notes_read_as_sentences() {
    assert_eq!(and_list(&["the SSH server"]), "the SSH server");
    assert_eq!(and_list(&["the SSH server", "Tailscale"]), "the SSH server and Tailscale");
    assert_eq!(and_list(&["TeleFlock", "the SSH server", "Tailscale"]), "TeleFlock, the SSH server and Tailscale");
    let o = Outcome { raised: BTreeSet::from([Target::TeleFlock, Target::Tailscale]), not: BTreeMap::from([(Target::Ssh, Why::NeedsRoot)]), own_unit: None };
    assert_eq!(note(&o, Os::Linux).as_deref(), Some("needs root to raise the SSH server"));
    assert_eq!(clip(&"x".repeat(200), 160).chars().count(), 161);
}

#[test]
fn the_log_line_says_how_without_pids() {
    let sys = Recorder::new(cgroup_root_host());
    let mut state = State::default();
    let (facts, plan, o) = check(&sys, &Services::Discover, &mut state, Instant::now(), false);
    let s = status(&o, facts.os, 1);
    assert_eq!(
        summary(&plan, &o, &s),
        "raised TeleFlock (weights 1000 on teleflock-hostd-4809-1794591303200.scope); SSH server (weights 1000 on ssh.service); Tailscale (weights 1000 on tailscaled.service)"
    );
    // The probe starts failing: the weights go back, and the line says so once.
    *sys.probe_ok.lock().unwrap() = false;
    let (facts, plan, o) = check(&sys, &Services::Untouched, &mut state, Instant::now(), true);
    let s = status(&o, facts.os, 2);
    assert_eq!(
        summary(&plan, &o, &s),
        "nothing raised; tf-hostd's own weights on teleflock-hostd-4809-1794591303200.scope put back; TeleFlock stays at normal priority: systemd could not give the commands it starts a scope of their own"
    );
    // Per-connection processes come and go: the line names how, not which.
    let p = |pid| Proc { pid, unit: None, weights: false, autogroup: true };
    let mut facts = nice_host(true);
    facts.services[0].1 = vec![p(109), p(2001), p(2002)];
    let (facts, plan, o) = check(&Recorder::new(facts), &Services::Discover, &mut State::default(), Instant::now(), false);
    assert_eq!(
        summary(&plan, &o, &status(&o, facts.os, 3)),
        "raised TeleFlock (nice -10 with its autogroup); SSH server (nice -10 with its autogroup); Tailscale (nice -10 with its autogroup)"
    );
}

/// tf-hostd on a machine with 16 GiB whose root may change every slice.
fn with_memory(units: &[(&str, u64)]) -> (Recorder, State) {
    let mut sys = Recorder::new(cgroup_root_host());
    sys.floors = Floors::new(16 * GIB, units);
    (sys, State::new(true))
}

/// The calls that concern memory.
fn floors_set(sys: &Recorder) -> Vec<String> {
    sys.calls().into_iter().filter(|c| c.starts_with("floor ")).collect()
}

const OWN_NAME: &str = "teleflock-hostd-4809-1794591303200.scope";

#[test]
fn teleflocks_memory_floor_reaches_through_its_slice_and_goes_with_the_weights() {
    let (sys, mut state) = with_memory(&[(OWN, 0), ("/system.slice", 0), ("/system.slice/ssh.service", 0)]);
    run(&sys, &Services::Discover, &mut state);
    assert_eq!(floors_set(&sys), [format!("floor {OWN_NAME} 1024 MiB"), "floor system.slice 1024 MiB".into()], "neither the SSH server nor Tailscale");
    run(&sys, &Services::Discover, &mut state);
    assert_eq!(floors_set(&sys), [] as [&str; 0], "as it is");
    // The weights go back (the probe fails), and so do the floors.
    *sys.probe_ok.lock().unwrap() = false;
    check(&sys, &Services::Discover, &mut state, Instant::now(), true);
    assert_eq!(floors_set(&sys), [format!("floor {OWN_NAME} 0 MiB"), "floor system.slice 0 MiB".into()]);
    // tf-hostd stops while they are up.
    *sys.probe_ok.lock().unwrap() = true;
    run(&sys, &Services::Discover, &mut state);
    sys.calls();
    state.keep_memory(&sys, None);
    assert_eq!(floors_set(&sys), [format!("floor {OWN_NAME} 0 MiB"), "floor system.slice 0 MiB".into()]);
}

#[test]
fn a_slices_own_floor_and_those_of_others_in_it_are_respected() {
    // A database with 4 GiB in a slice that has 2 of its own: the sum, then what it had.
    let (sys, mut state) = with_memory(&[(OWN, 0), ("/system.slice", 2 * GIB), ("/system.slice/postgresql.service", 4 * GIB)]);
    run(&sys, &Services::Discover, &mut state);
    assert_eq!(floors_set(&sys), [format!("floor {OWN_NAME} 1024 MiB"), "floor system.slice 5120 MiB".into()]);
    state.keep_memory(&sys, None);
    assert_eq!(floors_set(&sys), [format!("floor {OWN_NAME} 0 MiB"), "floor system.slice 2048 MiB".into()]);
    // Higher ones stay, before and after.
    let (sys, mut state) = with_memory(&[(OWN, 3 * GIB), ("/system.slice", u64::MAX)]);
    run(&sys, &Services::Discover, &mut state);
    state.keep_memory(&sys, None);
    assert_eq!(floors_set(&sys), [] as [&str; 0]);
}

/// A tf-hostd that was killed leaves its floor on the slice, noted there: the next one knows what
/// it was before.
#[test]
fn a_floor_an_earlier_daemon_left_is_taken_over() {
    let (sys, mut state) = with_memory(&[(OWN, 0), ("/system.slice", 0)]);
    let left = Floor { now: 5 * GIB, before: Some(2 * GIB) };
    sys.floors.floors.lock().unwrap().insert("/system.slice".into(), left);
    run(&sys, &Services::Discover, &mut state);
    assert_eq!(floors_set(&sys), [format!("floor {OWN_NAME} 1024 MiB"), "floor system.slice 2048 MiB".into()], "2 GiB of its own cover what is asked for now");
}

#[test]
fn a_nested_slice_is_covered_up_to_the_top() {
    let scope = "/system.slice/system-tools.slice/teleflock-hostd-1-2.scope";
    let (sys, mut state) = with_memory(&[(scope, 0), ("/system.slice/system-tools.slice", 0), ("/system.slice", 0)]);
    sys.facts.lock().unwrap().own = proc_in(4833, Manager::System, scope, true);
    run(&sys, &Services::Untouched, &mut state);
    assert_eq!(floors_set(&sys), ["floor teleflock-hostd-1-2.scope 1024 MiB", "floor system-tools.slice 1024 MiB", "floor system.slice 1024 MiB"]);
    state.keep_memory(&sys, None);
    assert_eq!(floors_set(&sys), ["floor teleflock-hostd-1-2.scope 0 MiB", "floor system-tools.slice 0 MiB", "floor system.slice 0 MiB"]);
}

#[test]
fn memory_is_left_alone_where_a_floor_does_nothing_or_is_not_teleflocks_to_set() {
    let units = [(OWN, 0), ("/system.slice", 0)];
    // A container whose limit sits above its own root.
    let (mut sys, mut state) = with_memory(&units);
    sys.floors.memory.floors = false;
    run(&sys, &Services::Discover, &mut state);
    assert_eq!(floors_set(&sys), [] as [&str; 0]);
    // No memory controller.
    let (sys, mut state) = with_memory(&[]);
    run(&sys, &Services::Discover, &mut state);
    assert_eq!(floors_set(&sys), [] as [&str; 0]);
    // A lab: itself, never the slice the real tf-hostd is in too.
    let (sys, mut state) = with_memory(&units);
    state.slices = false;
    run(&sys, &Services::Untouched, &mut state);
    assert_eq!(floors_set(&sys), [format!("floor {OWN_NAME} 1024 MiB")]);
    // A user's own manager has no say over the slices above it.
    let user = "/user.slice/user-1000.slice/user@1000.service/app.slice/teleflock-hostd-1-2.scope";
    let (sys, mut state) = with_memory(&[(user, 0)]);
    sys.facts.lock().unwrap().own = proc_in(4833, Manager::User, user, true);
    run(&sys, &Services::Untouched, &mut state);
    assert_eq!(floors_set(&sys), [] as [&str; 0]);
}

#[test]
fn the_floors_follow_the_hosts_memory_and_what_omp_holds() {
    use memory::{agents_floor, own_floor};
    assert_eq!((own_floor(64 * GIB), own_floor(4 * GIB)), (GIB, 512 * MIB), "an eighth, 1 GiB at most");
    assert_eq!(agents_floor(64 * GIB, 8 * GIB), 10 * GIB, "a quarter more than they hold");
    assert_eq!(agents_floor(16 * GIB, 8 * GIB), 4 * GIB, "a quarter of the memory at most");
    assert_eq!(agents_floor(64 * GIB, 31 * MIB), 128 * MIB, "herdr alone");
    assert_eq!(own_floor(16_384_256 * 1024) % MIB, 0, "whole pages read back as they were set");
}

/// tf-hostd's own pages stay in RAM while it is small.
#[test]
fn teleflocks_pages_are_locked_only_while_it_holds_little() {
    struct Host {
        resident: Mutex<u64>,
        refuses: bool,
        calls: Mutex<Vec<bool>>,
    }
    impl System for Host {
        fn observe(&self, _: &Services) -> Facts {
            unreachable!()
        }
        fn probe(&self, _: Manager) -> bool {
            unreachable!()
        }
        fn raise_weights(&self, _: &Unit) -> Result<Replaced, Fail> {
            unreachable!()
        }
        fn restore_weights(&self, _: &Unit, _: &Replaced) -> Result<(), Fail> {
            unreachable!()
        }
        fn renice(&self, _: u32, _: bool) -> Result<(), Fail> {
            unreachable!()
        }
        fn raise_class(&self, _: u32) -> Result<(), Fail> {
            unreachable!()
        }
        fn place(&self, _: Manager, _: &str, _: &str, _: u32) -> Result<(), Fail> {
            unreachable!()
        }
        fn resident(&self) -> u64 {
            *self.resident.lock().unwrap()
        }
        fn lock(&self, on: bool) -> Result<(), Fail> {
            self.calls.lock().unwrap().push(on);
            if self.refuses { Err(Fail::Denied) } else { Ok(()) }
        }
    }
    let host = |refuses| Host { resident: Mutex::default(), refuses, calls: Mutex::default() };
    // Whether a look locks or unlocks.
    let look = |lock: &mut memory::Lock, host: &Host, mib: u64| {
        *host.resident.lock().unwrap() = mib * MIB;
        lock.look(host);
        host.calls.lock().unwrap().pop()
    };
    let (h, mut lock) = (host(false), memory::Lock::default());
    assert_eq!(look(&mut lock, &h, 300), None, "before the first check says how much memory there is");
    lock.bound(16 * GIB);
    assert_eq!(look(&mut lock, &h, 300), Some(true));
    assert_eq!(look(&mut lock, &h, 1024), None);
    assert_eq!(look(&mut lock, &h, 1025), Some(false), "it holds too much to keep that from the agents");
    assert_eq!(look(&mut lock, &h, 1000), None, "not back and forth around the limit");
    assert_eq!(look(&mut lock, &h, 768), Some(true));
    // Not allowed (a limit it may not raise): never tried again.
    let (h, mut lock) = (host(true), memory::Lock::default());
    lock.bound(16 * GIB);
    assert_eq!(look(&mut lock, &h, 300), Some(true));
    assert_eq!(look(&mut lock, &h, 300), None);
}

/// The agents' sweep on a host made up here: its scopes start, empty and go the way systemd's do.
mod sweep {
    use std::collections::HashSet;
    use std::sync::MutexGuard;

    use super::super::agents::{Agents, Kept, Session, switched_on};
    use super::super::system::{Runs, Who};
    use super::*;

    const HERDR: &str = "/system.slice/teleflock-herdr-default-5825-1797940345986.scope";
    const WORK: &str = "/system.slice/teleflock-work-default-5825-1797940345986.scope";

    #[derive(Default)]
    struct Host {
        /// What each process runs, and its cgroup.
        procs: BTreeMap<u32, (Who, String)>,
        /// The weight of each scope that runs, by cgroup.
        scopes: BTreeMap<String, u64>,
        /// (parent, child): the parent starts the child right before it is moved.
        forks: Vec<(u32, u32)>,
        /// (cgroup, pid): listed there still, though the process has ended or gone elsewhere.
        stale: Vec<(&'static str, u32)>,
        /// Cgroups that refuse processes or weights.
        denied: Vec<&'static str>,
        /// What each process holds, in MiB.
        holds: BTreeMap<u32, u64>,
        calls: Vec<String>,
    }

    impl Host {
        fn call(&mut self, line: String, cgroup: &str) -> Result<(), Fail> {
            self.calls.push(line);
            if self.denied.contains(&cgroup) { Err(Fail::Denied) } else { Ok(()) }
        }

        fn run(&mut self, pid: u32, parent: u32, runs: Runs, cgroup: &str) {
            self.scopes.entry(cgroup.into()).or_insert(100);
            self.procs.insert(pid, (Who { runs, parent, start: u64::from(pid) }, cgroup.into()));
        }

        fn place(&mut self, pid: u32, cgroup: &str) {
            for (_, child) in self.forks.extract_if(.., |(parent, _)| *parent == pid).collect::<Vec<_>>() {
                let here = self.procs[&pid].1.clone();
                self.run(child, pid, Runs::Other, &here);
            }
            self.procs.get_mut(&pid).unwrap().1 = cgroup.into();
            self.collect();
        }

        /// systemd's part: a scope goes with its last process.
        fn collect(&mut self) {
            let Host { procs, scopes, .. } = self;
            scopes.retain(|scope, _| procs.values().any(|(_, cgroup)| cgroup == scope));
        }
    }

    struct Fake(Mutex<Host>, Floors);

    impl Fake {
        fn empty() -> Fake {
            Fake(Mutex::default(), Floors::default())
        }
        /// A herdr server with one pane: its shell, an omp in it, the build that omp runs and a
        /// helper of omp's.
        fn busy() -> Fake {
            let mut h = Host::default();
            h.run(5897, 1, Runs::Herdr, HERDR);
            h.run(5961, 5897, Runs::Other, HERDR);
            h.run(6601, 5961, Runs::Omp, HERDR);
            h.run(7000, 6601, Runs::Other, HERDR);
            h.run(7001, 7000, Runs::Other, HERDR);
            h.run(7112, 1, Runs::OmpHelper, HERDR);
            Fake(Mutex::new(h), Floors::default())
        }

        fn host(&self) -> MutexGuard<'_, Host> {
            self.0.lock().unwrap()
        }

        /// `pid` starts `child` where it is itself.
        fn starts(&self, pid: u32, child: u32) {
            let mut h = self.host();
            let cgroup = h.procs[&pid].1.clone();
            h.run(child, pid, Runs::Other, &cgroup);
        }

        fn ends(&self, pids: &[u32]) {
            let mut h = self.host();
            h.procs.retain(|pid, _| !pids.contains(pid));
            h.collect();
        }

        fn inside(&self, cgroup: &str) -> Vec<u32> {
            self.host().procs.iter().filter(|(_, (_, c))| c == cgroup).map(|(pid, _)| *pid).collect()
        }

        fn weight(&self, cgroup: &str) -> Option<u64> {
            self.host().scopes.get(cgroup).copied()
        }
    }

    /// `herdr-default` for the scope of that name.
    fn short(unit: &Unit) -> &str {
        let name = unit.name.trim_start_matches("teleflock-").trim_end_matches(".scope");
        name.rsplitn(3, '-').last().unwrap()
    }

    impl System for Fake {
        fn observe(&self, _: &Services) -> Facts {
            unreachable!()
        }
        fn probe(&self, _: Manager) -> bool {
            unreachable!()
        }
        fn renice(&self, _: u32, _: bool) -> Result<(), Fail> {
            unreachable!()
        }
        fn raise_class(&self, _: u32) -> Result<(), Fail> {
            unreachable!()
        }
        fn place(&self, _: Manager, _: &str, _: &str, _: u32) -> Result<(), Fail> {
            unreachable!()
        }

        fn raise_weights(&self, unit: &Unit) -> Result<Replaced, Fail> {
            let mut h = self.host();
            let rides = h.procs.values().filter(|(who, cgroup)| *cgroup == unit.cgroup && !matches!(who.runs, Runs::Herdr | Runs::Omp)).count();
            assert_eq!(rides, 0, "raised with the agents' work in it");
            h.call(format!("raise {}", short(unit)), &unit.cgroup)?;
            let weight = h.scopes.get_mut(&unit.cgroup).ok_or(Fail::Gone)?;
            let before = std::mem::replace(weight, WEIGHT);
            Ok(if before == WEIGHT { Replaced::default() } else { Replaced { cpu: Some(before), io: Some(before) } })
        }

        fn restore_weights(&self, unit: &Unit, replaced: &Replaced) -> Result<(), Fail> {
            let mut h = self.host();
            h.calls.push(format!("restore {}", short(unit)));
            *h.scopes.get_mut(&unit.cgroup).ok_or(Fail::Gone)? = replaced.cpu.unwrap();
            Ok(())
        }

        fn weighable_unit(&self, pid: u32) -> Option<Unit> {
            Some(super::unit(Manager::System, &self.cgroup(pid)?))
        }

        fn cgroup(&self, pid: u32) -> Option<String> {
            Some(self.host().procs.get(&pid)?.1.clone())
        }

        fn members(&self, unit: &Unit) -> Option<Vec<u32>> {
            let stale: Vec<u32> = self.host().stale.iter().filter(|(cgroup, _)| *cgroup == unit.cgroup).map(|(_, pid)| *pid).collect();
            let runs = self.weight(&unit.cgroup).is_some();
            (runs || !stale.is_empty()).then(|| [self.inside(&unit.cgroup), stale].concat())
        }

        fn who(&self, pid: u32) -> Option<Who> {
            Some(self.host().procs.get(&pid)?.0)
        }

        fn raised_before(&self, unit: &Unit) -> Option<Replaced> {
            (self.weight(&unit.cgroup) == Some(WEIGHT)).then_some(Replaced { cpu: Some(100), io: Some(100) })
        }

        fn start(&self, scope: &Unit, _: &str, pid: u32) -> Result<(), Fail> {
            let mut h = self.host();
            h.call(format!("start {} {pid}", short(scope)), &scope.cgroup)?;
            assert_eq!(h.scopes.insert(scope.cgroup.clone(), 100), None, "it runs already");
            h.place(pid, &scope.cgroup);
            Ok(())
        }

        fn join(&self, unit: &Unit, pid: u32) -> Result<(), Fail> {
            let mut h = self.host();
            h.call(format!("join {} {pid}", short(unit)), &unit.cgroup)?;
            if !h.scopes.contains_key(&unit.cgroup) || !h.procs.contains_key(&pid) {
                return Err(Fail::Gone);
            }
            h.place(pid, &unit.cgroup);
            Ok(())
        }

        fn memory(&self) -> Memory {
            self.1.memory
        }

        fn held(&self, pids: &[u32]) -> u64 {
            pids.iter().filter_map(|pid| self.host().holds.get(pid).copied()).sum::<u64>() * MIB
        }

        fn floor(&self, unit: &Unit) -> Option<Floor> {
            self.1.get(unit)
        }

        fn floors_in(&self, slice: &Unit) -> Vec<Floor> {
            self.1.inside(slice)
        }

        fn set_floor(&self, unit: &Unit, floor: Floor) -> Result<(), Fail> {
            let line = self.1.set(unit, floor);
            self.host().calls.push(line);
            Ok(())
        }
    }

    /// A tf-hostd that sweeps once a second.
    struct Daemon {
        agents: Agents,
        now: Instant,
    }

    impl Daemon {
        fn new() -> Daemon {
            Daemon { agents: Agents::default(), now: Instant::now() }
        }

        /// The next sweep, with herdr's server and the live omp as tf-hostd knows them now: what it
        /// changed.
        fn sweep(&mut self, host: &Fake, server: u32, omp: &[u32]) -> Vec<String> {
            self.sweep_all(host, &[("default", Some(server))], omp)
        }

        fn sweep_all(&mut self, host: &Fake, sessions: &[(&str, Option<u32>)], omp: &[u32]) -> Vec<String> {
            self.now += Duration::from_secs(1);
            let sessions: Vec<Session> = sessions.iter().map(|(name, server)| Session { name: name.to_string(), server: *server }).collect();
            self.agents.sweep(host, &sessions, &omp.iter().copied().collect::<HashSet<u32>>(), self.now);
            std::mem::take(&mut host.host().calls)
        }

        fn kept(&self) -> Option<Kept> {
            self.agents.kept().remove("default")
        }
    }

    const NOTHING: [&str; 0] = [];

    #[test]
    fn the_agents_work_leaves_before_the_weights_go_up() {
        let (host, mut hostd) = (Fake::busy(), Daemon::new());
        // The build starts one more process while it is moved: the same sweep takes that too.
        host.host().forks.push((7000, 7002));
        assert_eq!(
            hostd.sweep(&host, 5897, &[6601]),
            ["start work-default 5961", "join work-default 7000", "join work-default 7001", "join work-default 7112", "join work-default 7002", "raise herdr-default"]
        );
        assert_eq!((host.inside(HERDR), host.weight(HERDR)), (vec![5897, 6601], Some(1000)));
        assert_eq!((host.inside(WORK), host.weight(WORK)), (vec![5961, 7000, 7001, 7002, 7112], Some(100)));
        assert_eq!(hostd.kept(), Some(Kept::Raised));
        assert_eq!(hostd.sweep(&host, 5897, &[6601]), NOTHING, "nothing to do");
    }

    /// A build that starts another process whenever one is moved: the weights wait for the end of it.
    #[test]
    fn a_scope_that_does_not_clear_keeps_its_weight() {
        let (host, mut hostd) = (Fake::busy(), Daemon::new());
        host.host().forks = (9000..9012).map(|child| (if child == 9000 { 7000 } else { child - 1 }, child)).collect();
        hostd.sweep(&host, 5897, &[6601]);
        assert_eq!((host.weight(HERDR), hostd.kept()), (Some(100), None));
        hostd.sweep(&host, 5897, &[6601]);
        assert_eq!((host.weight(HERDR), hostd.kept()), (Some(1000), Some(Kept::Raised)));
    }

    #[test]
    fn what_omp_starts_leaves_with_the_next_sweep() {
        let (host, mut hostd) = (Fake::busy(), Daemon::new());
        hostd.sweep(&host, 5897, &[6601]);
        host.starts(6601, 8000);
        host.starts(5897, 8001);
        assert_eq!(hostd.sweep(&host, 5897, &[6601]), ["join work-default 8000", "join work-default 8001"], "a command of omp's and a new pane");
        host.starts(8000, 8002);
        assert_eq!(host.inside(WORK), [5961, 7000, 7001, 7112, 8000, 8001, 8002], "their children are born there");
        assert_eq!(hostd.sweep(&host, 5897, &[6601]), NOTHING);
    }

    #[test]
    fn an_omp_the_daemon_learns_of_later_comes_back() {
        let (host, mut hostd) = (Fake::busy(), Daemon::new());
        // tf-hostd just started: no agent is on the board yet, and herdr alone stays.
        hostd.sweep(&host, 5897, &[]);
        assert_eq!(host.inside(HERDR), [5897]);
        assert_eq!(hostd.sweep(&host, 5897, &[6601]), ["join herdr-default 6601"]);
        // A new agent's omp starts below its pane's shell, with the work.
        host.starts(5897, 8000);
        hostd.sweep(&host, 5897, &[6601]);
        host.host().run(8001, 8000, Runs::Omp, WORK);
        assert_eq!(hostd.sweep(&host, 5897, &[6601]), NOTHING, "not known yet");
        assert_eq!(hostd.sweep(&host, 5897, &[6601, 8001]), ["join herdr-default 8001"]);
        assert_eq!(host.inside(HERDR), [5897, 6601, 8001]);
    }

    /// An omp an agent starts (in a terminal of its bash tool, or as a service of omp's) is that
    /// agent's work, whichever of the two tf-hostd hears of first.
    #[test]
    fn an_omp_another_omp_started_stays_with_the_work() {
        let (host, mut hostd) = (Fake::busy(), Daemon::new());
        host.host().run(8000, 7000, Runs::Omp, HERDR);
        host.host().run(8001, 7112, Runs::Omp, HERDR);
        hostd.sweep(&host, 5897, &[8000, 8001]);
        assert_eq!(host.inside(HERDR), [5897, 8000], "8000 looks like an agent's while the one that started it is not known");
        assert_eq!(hostd.sweep(&host, 5897, &[6601, 8000, 8001]), ["join herdr-default 6601", "join work-default 8000"]);
        assert_eq!(host.inside(HERDR), [5897, 6601]);
        assert_eq!(hostd.sweep(&host, 5897, &[6601, 8000, 8001]), NOTHING);
    }

    #[test]
    fn a_reused_pid_and_processes_elsewhere_are_left_alone() {
        let (host, mut hostd) = (Fake::busy(), Daemon::new());
        const DOCKER: &str = "/system.slice/docker-0a1b.scope";
        host.host().run(3000, 1, Runs::Omp, DOCKER);
        host.host().run(3001, 1, Runs::Other, DOCKER);
        // 5961 was an agent's omp once and is a shell by now; 3000 runs in a container. 3001 was in
        // herdr's scope when it was listed and is another process since; 3002 has ended.
        host.host().stale = vec![(HERDR, 3001), (HERDR, 3002), (WORK, 3000)];
        let calls = hostd.sweep(&host, 5897, &[5961, 6601, 3000, 3002]);
        assert_eq!(calls, ["start work-default 5961", "join work-default 7000", "join work-default 7001", "join work-default 7112", "raise herdr-default"]);
        assert_eq!(host.inside(DOCKER), [3000, 3001]);
        assert_eq!(hostd.sweep(&host, 5897, &[5961, 6601, 3000, 3002]), NOTHING);
    }

    #[test]
    fn a_work_scope_that_went_is_started_again() {
        let (host, mut hostd) = (Fake::busy(), Daemon::new());
        hostd.sweep(&host, 5897, &[6601]);
        host.ends(&[5961, 7000, 7001, 7112]);
        assert_eq!(host.weight(WORK), None, "systemd collected it");
        host.starts(6601, 8000);
        assert_eq!(hostd.sweep(&host, 5897, &[6601]), ["start work-default 8000"]);
        // Its last process ends between the look and the move.
        host.ends(&[8000]);
        host.starts(6601, 8001);
        host.host().stale = vec![(WORK, 8000)];
        assert_eq!(hostd.sweep(&host, 5897, &[6601]), ["join work-default 8001", "start work-default 8001"]);
        assert_eq!((host.inside(HERDR), host.weight(HERDR)), (vec![5897, 6601], Some(1000)));
    }

    #[test]
    fn a_failed_move_puts_the_weights_back_and_says_so() {
        let (host, mut hostd) = (Fake::busy(), Daemon::new());
        hostd.sweep(&host, 5897, &[6601]);
        host.starts(6601, 8000);
        host.host().denied = vec![WORK];
        assert_eq!(hostd.sweep(&host, 5897, &[6601]), ["join work-default 8000", "restore herdr-default"]);
        assert_eq!(host.weight(HERDR), Some(100), "what omp starts rides on nothing");
        let note = "herdr and omp stay at normal priority: systemd could not give what the agents run a scope of its own";
        assert_eq!(hostd.kept(), Some(Kept::Not(note.into())));
        // Tried again after a minute, and it works by then.
        host.host().denied.clear();
        assert_eq!(hostd.sweep(&host, 5897, &[6601]), NOTHING);
        hostd.now += Duration::from_secs(60);
        assert_eq!(hostd.sweep(&host, 5897, &[6601]), ["join work-default 8000", "raise herdr-default"]);
        assert_eq!(hostd.kept(), Some(Kept::Raised));
    }

    #[test]
    fn weights_that_are_refused_are_said_too() {
        let (host, mut hostd) = (Fake::busy(), Daemon::new());
        host.host().denied = vec![HERDR];
        hostd.sweep(&host, 5897, &[6601]);
        assert_eq!(hostd.kept(), Some(Kept::Not("could not raise herdr and omp: the system does not permit it".into())));
        assert_eq!(host.weight(HERDR), Some(100));
    }

    #[test]
    fn a_live_handoff_keeps_herdr_raised() {
        let (host, mut hostd) = (Fake::busy(), Daemon::new());
        hostd.sweep(&host, 5897, &[6601]);
        // The old server starts the new one, hands its panes over and exits; tf-hostd hears of the
        // new one a moment later.
        host.host().run(9500, 5897, Runs::Herdr, HERDR);
        assert_eq!(hostd.sweep(&host, 5897, &[6601]), ["join work-default 9500"]);
        host.ends(&[5897]);
        assert_eq!(hostd.sweep(&host, 5897, &[6601]), NOTHING);
        assert_eq!(hostd.sweep(&host, 9500, &[6601]), ["join herdr-default 9500"]);
        assert_eq!((host.inside(HERDR), host.weight(HERDR)), (vec![6601, 9500], Some(1000)));
    }

    /// With no omp to keep it, herdr's scope goes with the old server.
    #[test]
    fn a_live_handoff_without_agents_gets_a_new_scope() {
        for restarted in [false, true] {
            let (host, mut hostd) = (Fake::busy(), Daemon::new());
            host.ends(&[6601]);
            hostd.sweep(&host, 5897, &[]);
            host.host().run(9500, 5897, Runs::Herdr, HERDR);
            hostd.sweep(&host, 5897, &[]);
            host.ends(&[5897]);
            assert_eq!(host.weight(HERDR), None);
            if restarted {
                // An update of tf-hostd at that moment: the next one finds the server with the work.
                hostd = Daemon::new();
            }
            assert_eq!(hostd.sweep(&host, 9500, &[]), ["start herdr-default 9500", "raise herdr-default"], "restarted: {restarted}");
            assert_eq!((host.inside(HERDR), host.weight(HERDR)), (vec![9500], Some(1000)));
        }
    }

    #[test]
    fn a_new_server_in_a_scope_of_its_own_is_split_there() {
        let (host, mut hostd) = (Fake::busy(), Daemon::new());
        hostd.sweep(&host, 5897, &[6601]);
        // Restart herdr: a build outlives the old server, in its work scope.
        const NEW: &str = "/system.slice/teleflock-herdr-default-5825-1797940999999.scope";
        host.ends(&[5897, 5961, 7112]);
        host.host().run(9500, 1, Runs::Herdr, NEW);
        host.host().run(9501, 9500, Runs::Other, NEW);
        assert_eq!(hostd.sweep(&host, 9500, &[6601]), ["restore herdr-default", "start work-default 9501", "raise herdr-default"]);
        assert_eq!((host.weight(HERDR), host.weight(NEW)), (Some(100), Some(1000)), "an omp left over in the old scope is nobody's to sweep");
        assert_eq!(host.inside(NEW.replace("herdr", "work").as_str()), [9501]);
    }

    #[test]
    fn each_herdr_session_has_its_own_two_scopes() {
        let (host, mut hostd) = (Fake::busy(), Daemon::new());
        const OTHER: &str = "/system.slice/teleflock-herdr-second-5825-1797940345986.scope";
        const OTHER_WORK: &str = "/system.slice/teleflock-work-second-5825-1797940345986.scope";
        host.host().run(400, 1, Runs::Herdr, OTHER);
        host.host().run(401, 400, Runs::Other, OTHER);
        host.host().run(402, 401, Runs::Omp, OTHER);
        let sessions = [("default", Some(5897)), ("second", Some(400))];
        hostd.sweep_all(&host, &sessions, &[6601, 402]);
        assert_eq!((host.inside(HERDR), host.inside(OTHER)), (vec![5897, 6601], vec![400, 402]));
        assert_eq!((host.weight(HERDR), host.weight(OTHER), host.weight(WORK), host.weight(OTHER_WORK)), (Some(1000), Some(1000), Some(100), Some(100)));
        // One of them in trouble leaves the other as it is.
        host.starts(402, 403);
        host.starts(6601, 8000);
        host.host().denied = vec![OTHER_WORK];
        assert_eq!(hostd.sweep_all(&host, &sessions, &[6601, 402]), ["join work-default 8000", "join work-second 403", "restore herdr-second"]);
        assert_eq!((host.weight(HERDR), host.weight(OTHER)), (Some(1000), Some(100)));
        assert_eq!(hostd.kept(), Some(Kept::Raised));
        assert!(matches!(hostd.agents.kept()["second"], Kept::Not(_)));
        // The second server is stopped, and its scope goes: the first goes on.
        host.ends(&[400, 401, 402, 403]);
        assert_eq!(hostd.sweep_all(&host, &[sessions[0], ("second", None)], &[6601]), NOTHING);
    }

    #[test]
    fn a_herdr_server_outside_teleflocks_scope_is_left_alone() {
        for elsewhere in [
            "/user.slice/user-0.slice/session-c3.scope",
            "/system.slice/herdr.service",
            "/system.slice/docker-0a1b.scope",
            OWN,
            // Another session's scope: this server was started in one of its panes.
            "/system.slice/teleflock-herdr-lab-default-1-2.scope",
        ] {
            let (host, mut hostd) = (Fake::empty(), Daemon::new());
            host.host().run(5897, 1, Runs::Herdr, elsewhere);
            host.host().run(5961, 5897, Runs::Other, elsewhere);
            assert_eq!(hostd.sweep(&host, 5897, &[]), NOTHING, "{elsewhere}");
            assert_eq!(hostd.kept(), None);
        }
        // A lab's herdr with the same session name, in a pane of the real one.
        let (host, mut lab) = (Fake::busy(), Daemon::new());
        host.host().run(9500, 5961, Runs::Herdr, HERDR);
        assert_eq!(lab.sweep(&host, 9500, &[]), NOTHING);
    }

    /// Host setup moves a server out of a login session while tf-hostd runs (`ops::scope`).
    #[test]
    fn a_server_moved_into_a_scope_of_teleflocks_is_split_within_a_minute() {
        let (host, mut hostd) = (Fake::empty(), Daemon::new());
        host.host().run(5897, 1, Runs::Herdr, "/user.slice/user-0.slice/session-c3.scope");
        hostd.sweep(&host, 5897, &[]);
        host.host().run(5897, 1, Runs::Herdr, HERDR);
        hostd.now += Duration::from_secs(60);
        assert_eq!(hostd.sweep(&host, 5897, &[]), ["raise herdr-default"]);
    }

    #[test]
    fn a_stopping_daemon_puts_the_weights_back_and_the_next_one_goes_on() {
        let (host, mut hostd) = (Fake::busy(), Daemon::new());
        hostd.sweep(&host, 5897, &[6601]);
        hostd.agents.stop(&host);
        assert_eq!(std::mem::take(&mut host.host().calls), ["restore herdr-default"]);
        assert_eq!((host.weight(HERDR), hostd.kept()), (Some(100), None));
        // One that was killed left them up, and what omp started since rides on them.
        hostd.sweep(&host, 5897, &[6601]);
        host.starts(6601, 8000);
        let mut next = Daemon::new();
        assert_eq!(next.sweep(&host, 5897, &[6601]), ["join work-default 8000", "raise herdr-default"]);
        next.agents.stop(&host);
        assert_eq!(host.weight(HERDR), Some(100), "as it was before the first raise");
    }

    /// herdr and omp keep what they hold and a quarter more; what the agents run keeps nothing.
    #[test]
    fn herdr_and_omp_keep_their_memory_while_they_are_raised() {
        let (mut host, mut hostd) = (Fake::busy(), Daemon::new());
        host.1 = Floors::new(64 * GIB, &[(HERDR, 0), (WORK, 0), ("/system.slice", 0)]);
        host.host().holds = BTreeMap::from([(5897, 24), (6601, 1000), (7000, 9000), (8000, 2000)]);
        hostd.agents = Agents::new(true);
        let floors = |calls: Vec<String>| calls.into_iter().filter(|c| c.starts_with("floor ")).map(|c| c.replace("teleflock-herdr-default-5825-1797940345986.scope", "herdr")).collect::<Vec<_>>();
        assert_eq!(floors(hostd.sweep(&host, 5897, &[6601])), ["floor herdr 1280 MiB", "floor system.slice 1280 MiB"]);
        assert_eq!(hostd.sweep(&host, 5897, &[6601]), NOTHING);
        // Another agent: at once. One that grows: with the next look, 5 minutes later.
        host.host().run(8000, 5961, Runs::Omp, WORK);
        assert_eq!(floors(hostd.sweep(&host, 5897, &[6601, 8000])), ["floor herdr 3840 MiB", "floor system.slice 3840 MiB"]);
        host.host().holds.insert(8000, 3000);
        assert_eq!(hostd.sweep(&host, 5897, &[6601, 8000]), NOTHING);
        hostd.now += EVERY;
        assert_eq!(floors(hostd.sweep(&host, 5897, &[6601, 8000])), ["floor herdr 5120 MiB", "floor system.slice 5120 MiB"]);
        // A move fails, or tf-hostd stops: back with the weights.
        hostd.agents.stop(&host);
        assert_eq!(floors(std::mem::take(&mut host.host().calls)), ["floor herdr 0 MiB", "floor system.slice 0 MiB"]);
    }

    #[test]
    fn only_the_real_home_splits_herdrs_scope_unless_a_lab_asks_for_it() {
        assert!(switched_on(true, None));
        assert!(!switched_on(false, None) && !switched_on(false, Some(" ")));
        assert!(switched_on(false, Some("1")));
        assert!(!switched_on(true, Some("0")), "the real home can opt out");
    }

    #[test]
    fn the_status_names_herdr_and_omp() {
        let base = PriorityStatus { raised: vec!["TeleFlock".into()], note: Some("needs root to raise Tailscale".into()), checked_at: 3 };
        assert_eq!(labels(&with_agents(base.clone(), Some(Kept::Raised))), ["TeleFlock", "herdr", "omp"]);
        let s = with_agents(base.clone(), Some(Kept::Not("could not raise herdr and omp: x".into())));
        assert_eq!((labels(&s), s.note.as_deref()), (vec!["TeleFlock"], Some("needs root to raise Tailscale; could not raise herdr and omp: x")));
        assert_eq!(with_agents(base.clone(), None), base, "a herdr of one's own is not mentioned");
    }
}

/// Forwarded commands get a gate only while tf-hostd's own unit carries raised weights; the gate
/// moves the held process into a fresh `teleflock-forward-…` scope of that unit's manager.
#[cfg(target_os = "linux")]
#[test]
fn forwarded_commands_move_out_only_while_teleflocks_unit_is_raised() {
    use std::os::unix::process::CommandExt;
    let sys = Arc::new(Recorder::new(cgroup_root_host()));
    assert!(gate_for(None, sys.clone()).is_none(), "not raised: they start as always");
    let gate = gate_for(Some(Manager::User), sys.clone()).expect("a gate while raised");
    let mut cmd = std::process::Command::new("/bin/sh");
    cmd.args(["-c", "exit 7"]);
    let mut held = gate.wrap(&cmd);
    let fd = gate.child_fd();
    // SAFETY: dup2 and fcntl are async-signal-safe.
    unsafe { held.pre_exec(move || work::keep(fd)) };
    let mut child = held.spawn().unwrap();
    let pid = child.id();
    gate.go(Some(pid)).unwrap();
    assert_eq!(child.wait().unwrap().code(), Some(7));
    let calls = sys.calls();
    assert_eq!(calls.len(), 1, "{calls:?}");
    assert!(calls[0].starts_with(&format!("place {pid} User teleflock-forward-")) && calls[0].ends_with(".scope"), "{calls:?}");
}

/// `HostInfo.priority` stays as the worker published it: `follow` sets it while the context is
/// created, before `state::start` takes the first host facts (`adopt_first_info`), and later
/// probes come through `set_info`; both get facts without it (the lab caught the first one).
#[cfg(unix)]
#[tokio::test]
async fn the_published_status_survives_the_first_probe_and_later_ones() {
    let dir = tempfile::tempdir().unwrap();
    let persist = crate::state::persist::Persist::load(dir.path().join("state.json"));
    let cancel = CancellationToken::new();
    cancel.cancel();
    let bridge = crate::bridge::BridgeHandle::bind(crate::bridge::BridgeEndpoint::Unix(dir.path().join("bridge.sock")), "s".into()).unwrap();
    let omp = crate::omp::OmpHandle::start(0, persist.clone(), cancel, bridge.clone()).await;
    let h = crate::state::StateHandle::new("lab", persist, omp, bridge);
    let status = PriorityStatus { raised: vec!["TeleFlock".into(), "SSH server".into()], note: Some("needs root to raise Tailscale".into()), checked_at: 5 };
    h.set_priority(Some(status.clone()));
    let probed = |hostname: &str| {
        let mut info = h.snapshot().info;
        info.priority = None;
        info.hostname = hostname.into();
        info
    };
    h.adopt_first_info(probed("first"));
    let info = h.snapshot().info;
    assert_eq!((info.hostname.as_str(), info.priority.as_ref()), ("first", Some(&status)), "the first probe");
    h.set_info(probed("reprobed"));
    let info = h.snapshot().info;
    assert_eq!((info.hostname.as_str(), info.priority), ("reprobed", Some(status)), "a later probe");
}

#[cfg(target_os = "linux")]
mod linux {
    use std::collections::HashSet;

    use super::super::agents::{Agents, Session};
    use super::super::system::Runs;
    use super::super::system::linux::*;
    use super::*;

    #[test]
    fn units_from_cgroup_paths() {
        assert_eq!(unit_of("/system.slice/ssh.service"), Some(unit(Manager::System, "/system.slice/ssh.service")));
        assert_eq!(unit_of(OWN), Some(unit(Manager::System, OWN)));
        let user = "/user.slice/user-1000.slice/user@1000.service/app.slice/teleflock-hostd-1-2.scope";
        assert_eq!(unit_of(user), Some(unit(Manager::User, user)));
        assert_eq!(unit_of("/user.slice/user-0.slice/session-c11.scope").map(|u| (u.manager, u.name)), Some((Manager::System, "session-c11.scope".into())));
        // A sub-cgroup inside a unit (delegation): the unit it belongs to.
        assert_eq!(unit_of("/system.slice/docker-1.scope/init").map(|u| u.cgroup), Some("/system.slice/docker-1.scope".into()));
        assert_eq!(unit_of("/"), None);
        assert_eq!(unit_of("/user.slice"), None);
    }

    #[test]
    fn root_cpu_group_decides_whether_autogroups_compete() {
        let v2 = "0::/system.slice/ssh.service\n";
        assert!(!in_root_cpu_group(v2, true, true), "a cgroup with CPU control");
        assert!(in_root_cpu_group(v2, true, false), "no CPU controller below the root");
        assert!(in_root_cpu_group("0::/\n", true, true), "the root cgroup itself");
        let v1 = "5:cpu,cpuacct:/\n1:name=systemd:/system.slice/ssh.service\n";
        assert!(in_root_cpu_group(v1, false, false));
        assert!(!in_root_cpu_group(&v1.replace("cpuacct:/", "cpuacct:/system.slice"), false, false));
        assert!(in_root_cpu_group("1:name=systemd:/x\n", false, false), "no cpu hierarchy");
    }

    #[test]
    fn proc_files() {
        let stat = "4242 (my (odd) prog) S 1 4242 4242 0 -1 4194560 1503 0 0 0 10 5 0 0 20 -10 3 0 98765";
        assert_eq!(parse_stat(stat), Some(("my (odd) prog", 1, -10)));
        assert_eq!(parse_stat("garbage"), None);
        assert_eq!(autogroup_nice("/autogroup-3120693 nice 0\n"), Some(0));
        assert_eq!(autogroup_nice("/autogroup-1 nice -10\n"), Some(-10));
        assert_eq!(io_weight("default 100\n8:0 200\n"), Some(100));
        assert_eq!(io_weight(""), None);
        assert!(is_server_cmdline(b"herdr\0--session\0tf-lab\0server\0"));
        assert!(is_server_cmdline(b"/usr/local/bin/herdr\0server\0"));
        assert!(is_server_cmdline(b"/usr/local/bin/herdr\0server\0--handoff-import\0/s/herdr-handoff-7.sock\07-17982\0"), "it took over by live handoff");
        assert!(is_server_cmdline(b"herdr\0--session\0server\0server\0"));
        assert!(!is_server_cmdline(b"herdr\0--session\0server\0status\0"));
        assert!(!is_server_cmdline(b"herdr\0server\0live-handoff\0"));
        assert!(!is_server_cmdline(b"herdr\0status\0--json\0"));
        assert!(!is_server_cmdline(b"herdr\0terminal\0session\0control\0p1\0"));
    }

    #[test]
    fn a_floor_counts_unless_the_containers_root_has_none() {
        assert!(floors_count(None, None), "the machine's own root");
        assert!(!floors_count(Some("0\n"), Some("max\n")), "a container whose limit sits above its root");
        assert!(floors_count(Some("26843545600\n"), Some("max\n")), "its host gave it one");
        assert!(floors_count(Some("0\n"), Some("8589934592\n")), "its limit sits on its root");
        assert_eq!(kib("MemFree: 12 kB\nMemTotal:       92160000 kB\n", "MemTotal:"), 92_160_000 * 1024);
        assert_eq!(kib("Name:\tomp\n", "VmSwap:"), 0);
        // What a unit had before is known while the floor is the one that was noted with it.
        assert_eq!(noted(b"0 134217728", 134_217_728), Some(0));
        assert_eq!(noted(b"0 134217728", 268_435_456), None, "someone else set it since");
        assert_eq!(noted(b"", 0), None);
    }

    #[test]
    fn omp_is_told_from_its_helpers_and_from_shells() {
        assert_eq!(omp_role(b"omp\0--config\0/root/.teleflock/omp-overlay.yml\0-e\0/root/.teleflock/ext/teleflock-bridge.ts\0"), Runs::Omp);
        assert_eq!(omp_role(b"/root/.local/bin/omp\0"), Runs::Omp);
        assert_eq!(omp_role(b"bun\0/root/.bun/bin/omp\0--resume\0"), Runs::Omp, "installed from npm");
        assert_eq!(omp_role(b"/root/.local/bin/omp\0__omp_worker_js_eval_process\0"), Runs::OmpHelper);
        assert_eq!(omp_role(b"bun\0/root/.bun/bin/omp\0__omp_worker_daemon\0"), Runs::OmpHelper);
        for other in [&b"/bin/sh\0-c\0omp\0"[..], b"bun\0run\0omp\0", b"vim\0/src/omp\0", b"omp-python-runner\0", b""] {
            assert_eq!(omp_role(other), Runs::Other, "{}", String::from_utf8_lossy(other));
        }
    }

    /// The split on this host's systemd, with throwaway processes in throwaway scopes of a slice of
    /// their own: a `sleep` for herdr's server, a pane's shell, a build and an omp in it (a shell by
    /// that name) that starts a command when told to. As root:
    /// `cargo test -p tf-hostd --lib -- priority::tests::linux::the_real --ignored --nocapture`.
    #[test]
    #[ignore = "moves throwaway processes between scopes of the real systemd"]
    fn the_real_scopes_are_split_and_put_back() {
        /// Ends every process of a cgroup of the test's own.
        fn end(unit: &Unit) {
            let _ = std::fs::write(format!("/sys/fs/cgroup{}/cgroup.kill", unit.cgroup), "1");
        }
        /// The test's slice: nothing of it is left, however the test ends.
        struct Throwaway(Unit);
        impl Drop for Throwaway {
            fn drop(&mut self) {
                end(&self.0);
                for verb in ["stop", "revert"] {
                    let _ = std::process::Command::new("systemctl").args(["--quiet", verb, &self.0.name]).status();
                }
            }
        }
        fn until<T>(what: &str, mut found: impl FnMut() -> Option<T>) -> T {
            let deadline = Instant::now() + Duration::from_secs(20);
            loop {
                if let Some(t) = found() {
                    return t;
                }
                assert!(Instant::now() < deadline, "{what}");
                std::thread::sleep(Duration::from_millis(20));
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let session = format!("tfprio-{}", std::process::id());
        let slice = Throwaway(unit(Manager::System, &format!("/tfprio{}.slice", std::process::id())));
        let name = tf_herdr::durable::unit_name(&format!("teleflock-herdr-{session}"), std::process::id(), 1);
        let mut herdr = std::process::Command::new("systemd-run");
        herdr.arg(format!("--slice={}", slice.0.name)).args(tf_herdr::durable::systemd_run_args(Manager::System, &name, "TeleFlock priority test"));
        herdr.args(["/bin/bash", "-c", "mkfifo go; (sleep 300 & (exec -a omp bash -c 'exec 4<>go; while read -r _ <&4; do sleep 301 & done') & wait) & exec -a herdr sleep 302"]);
        let mut herdr = herdr.current_dir(dir.path()).stdin(std::process::Stdio::null()).spawn().unwrap();
        let server = herdr.id();
        let home = until("no scope of its own that may be weighed", || weighable_unit(server).filter(|u| u.name == name));
        let work = Unit { name: home.name.replace("herdr", "work"), cgroup: home.cgroup.replace("herdr", "work"), ..home.clone() };
        let omp = until("no omp", || members(&home)?.into_iter().find(|pid| who(*pid).is_some_and(|w| w.runs == Runs::Omp)));
        until("no build", || (members(&home)?.len() == 4).then_some(()));

        let show = |when: &str| {
            println!("{when}");
            for unit in [&home, &work] {
                let Some(pids) = members(unit) else {
                    println!("  {}: not there", unit.name);
                    continue;
                };
                println!("  {}: cpu.weight, io.weight {:?}, memory.low {}, cgroup.procs:", unit.name, weights(unit), floor_of(&unit.cgroup).map_or(0, |f| f.now));
                for pid in pids {
                    let line = std::fs::read(format!("/proc/{pid}/cmdline")).unwrap_or_default();
                    println!("    {pid} {}", String::from_utf8_lossy(&line).replace('\0', " "));
                }
            }
        };
        let sorted = |unit: &Unit| {
            let mut pids = members(unit).unwrap_or_default();
            pids.sort_unstable();
            pids
        };
        let both = |a: u32, b: u32| vec![a.min(b), a.max(b)];
        let sys = system::real();
        let mut agents = Agents::default();
        let sweep = |agents: &mut Agents, server: u32| {
            let sessions = [Session { name: session.clone(), server: Some(server) }];
            agents.sweep(sys.as_ref(), &sessions, &HashSet::from([omp]), Instant::now());
        };

        show("before");
        assert_eq!(weights(&home), (100, 100));
        let started = Instant::now();
        sweep(&mut agents, server);
        show(&format!("after the first sweep ({:?})", started.elapsed()));
        assert_eq!((sorted(&home), weights(&home).0), (both(server, omp), 1000));
        assert_eq!((sorted(&work).len(), weights(&work)), (2, (100, 100)));
        let started = Instant::now();
        sweep(&mut agents, server);
        println!("a sweep with nothing to do took {:?}", started.elapsed());

        // omp starts a command; tf-hostd's worker looks once a second.
        let go = || std::fs::write(dir.path().join("go"), "\n").unwrap();
        let command = |known: &[u32]| {
            until("omp started nothing", || [&home, &work].into_iter().filter_map(members).flatten().find(|pid| !known.contains(pid) && who(*pid).is_some_and(|w| w.parent == omp)))
        };
        go();
        let first = command(&[]);
        let started = Instant::now();
        assert!(cgroup(first).is_some_and(|c| c == home.cgroup), "it starts where omp is");
        while cgroup(first).is_some_and(|c| c == home.cgroup) {
            std::thread::sleep(Duration::from_secs(1));
            sweep(&mut agents, server);
        }
        show(&format!("omp started {first}, which left {:?} later", started.elapsed()));
        assert!(started.elapsed() < Duration::from_secs(3));
        assert_eq!((cgroup(first), sorted(&home)), (Some(work.cgroup.clone()), both(server, omp)));

        // Memory: herdr's scope keeps some, and so does the slice, on top of what another unit in it
        // asks for; both go back.
        let floors = || [&home, &slice.0, &work].map(|u| floor_of(&u.cgroup).unwrap());
        let none = Floor { now: 0, before: None };
        memory::keep(sys.as_ref(), &home, Some(200 * MIB), true);
        println!("floors of herdr's scope, the slice and the work: {:?}", floors());
        let kept = Floor { now: 200 * MIB, before: Some(0) };
        assert_eq!(floors(), [kept, kept, none]);
        sys.set_floor(&work, Floor { now: 50 * MIB, before: None }).unwrap();
        memory::keep(sys.as_ref(), &home, Some(300 * MIB), true);
        assert_eq!(floors()[1], Floor { now: 350 * MIB, before: Some(0) });
        memory::keep(sys.as_ref(), &home, None, true);
        assert_eq!(floors(), [none, none, Floor { now: 50 * MIB, before: None }]);

        // All of the work ends, and omp starts the next command at once: the scope starts again.
        end(&work);
        until("the work did not end", || sorted(&work).is_empty().then_some(()));
        go();
        let second = command(&[first]);
        sweep(&mut agents, server);
        show(&format!("the work ended, then omp started {second}"));
        assert_eq!((sorted(&work), sorted(&home)), (vec![second], both(server, omp)));

        // A live handoff with no omp left: the new server is with the work, herdr's scope is gone.
        let mut next = std::process::Command::new("sleep").arg("303").spawn().unwrap();
        sys.join(&work, next.id()).unwrap();
        end(&home);
        herdr.wait().unwrap();
        until("herdr's scope stayed", || members(&home).is_none().then_some(()));
        sweep(&mut agents, next.id());
        show(&format!("after a handoff to {}", next.id()));
        assert_eq!((sorted(&home), weights(&home).0), (vec![next.id()], 1000));

        agents.stop(sys.as_ref());
        show("after tf-hostd stopped");
        assert_eq!(weights(&home), (100, 100));
        let cgroup = slice.0.cgroup.clone();
        drop(slice);
        next.wait().unwrap();
        until("the slice stayed", || floor_of(&cgroup).is_none().then_some(()));
    }

    /// `mlockall` for real, on this test's own process: as root, or without a limit on locked memory.
    #[test]
    #[ignore = "locks the test's memory; needs the right to"]
    fn the_real_pages_are_locked_and_given_back() {
        let locked = || kib(&std::fs::read_to_string("/proc/self/status").unwrap(), "VmLck:");
        assert_eq!(locked(), 0);
        lock(true).unwrap();
        // Mapped later: locked as well, once it is used.
        let later = vec![1u8; 32 << 20];
        println!("VmLck {} MiB, in RAM {} MiB", locked() / MIB, resident() / MIB);
        assert!(locked() >= later.len() as u64);
        lock(false).unwrap();
        assert_eq!(locked(), 0);
    }

    #[test]
    fn services_are_the_processes_init_started() {
        let table = vec![
            (109, "sshd".to_string(), 1),
            (2000, "sshd".to_string(), 109),
            (2001, "sshd-session".to_string(), 109),
            (93, "tailscaled".to_string(), 1),
            (206005, "tailscaled".to_string(), 93),
            // A container's sshd: its parent is the container's init.
            (5000, "sshd".to_string(), 4999),
        ];
        assert_eq!(started_by_init(&table, "sshd"), [109]);
        assert_eq!(started_by_init(&table, "tailscaled"), [93]);
        assert_eq!(started_by_init(&table, "dropbear"), Vec::<u32>::new());
    }

    /// The real observation of this host is read-only: whatever it finds, it changes nothing.
    #[test]
    fn observing_this_host_reads_only() {
        let facts = observe(&Services::Untouched);
        assert_eq!(facts.own.pid, std::process::id());
        assert!(facts.services.is_empty());
    }
}
