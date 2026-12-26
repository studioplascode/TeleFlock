//! Which connected app alerts for a notification (pure; architecture §3.21).
//!
//! Apps that negotiated `presence` follow tf-hostd's `alert` flag; older apps alert for every
//! notification by themselves and are left alone. With routing on:
//! - devices in use (presence `active`) alert at once;
//! - with no device in use, the escalation devices alert at once: the phones (they go with you),
//!   or every device when the policy says so or no phone is connected.
//!
//! A device whose settings switch the notification off (`Presence::alerts`) never alerts. In use,
//! nobody is told in its stead: its user is there and doesn't want to hear of it. Not in use, a
//! phone that wants none counts as not connected, so a computer still tells of a finished turn.
//!
//! Whoever alerted first, an unseen notification that waits for the user escalates after the
//! policy's delay: to the escalation devices that have not alerted yet, and to the push channels
//! that deliver unseen notifications (an iPhone with ntfy while the desktop app sits idle). It is
//! through once a phone has it ([`escalated`]): with none connected it waits for the next one.

use tf_proto::{DeviceKind, EscalateTo, Notification, NotifyPolicy, Presence, PresenceState};

use crate::clients::ClientHandle;

/// One app connected to the notification's herdr session.
#[derive(Debug, Clone, Copy)]
pub struct Candidate<'a> {
    pub id: &'a str,
    /// The device's name.
    pub device: &'a str,
    /// Negotiated `presence`: alerts only when told to.
    pub capable: bool,
    /// Its last report (`None`: not reported yet).
    pub presence: Option<&'a Presence>,
    /// Its settings let the notification alert (one that hasn't said, or an app before 0.10.2: yes).
    pub wants: bool,
}

impl<'a> Candidate<'a> {
    /// An app and what it said about its user and its alerts, for notification `n`.
    pub fn new(client: &'a ClientHandle, presence: Option<&'a Presence>, n: &Notification) -> Candidate<'a> {
        let wants = presence.and_then(|p| p.alerts.as_deref()).is_none_or(|kinds| n.wanted(kinds));
        Candidate { id: client.id(), device: &client.info().device, capable: client.features().presence, presence, wants }
    }

    fn active(&self) -> bool {
        self.presence.is_some_and(|p| p.state == PresenceState::Active)
    }

    fn phone(&self) -> bool {
        self.presence.is_some_and(|p| p.device == DeviceKind::Phone)
    }

    /// Whether it alerted already: on this connection (`alerted`: the apps' ids), or, a computer, on
    /// an earlier one (`rang_on`: the devices' names). What was sent to a phone's last connection
    /// may never have arrived; an app that did get it alerts once.
    pub fn had(&self, alerted: &[String], rang_on: &[String]) -> bool {
        alerted.iter().any(|a| a == self.id) || (!self.phone() && rang_on.iter().any(|d| d == self.device))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Decision {
    /// Presence-capable apps told to alert now.
    pub alert: Vec<String>,
    /// Arm the escalation timer.
    pub escalate_later: bool,
}

/// Routes a notification; `escalatable`: it escalates while nobody sees it.
pub fn route(policy: &NotifyPolicy, escalatable: bool, cands: &[Candidate]) -> Decision {
    let escalate_later = escalatable && policy.escalate_after_s > 0;
    let chosen = |of: &[&Candidate]| of.iter().filter(|c| c.wants).map(|c| c.id.to_string()).collect();
    let capable: Vec<&Candidate> = cands.iter().filter(|c| c.capable).collect();
    if !policy.route {
        return Decision { alert: chosen(&capable), escalate_later };
    }
    let in_use: Vec<&Candidate> = capable.iter().filter(|c| c.active()).copied().collect();
    if !in_use.is_empty() {
        return Decision { alert: chosen(&in_use), escalate_later };
    }
    // Nobody is using a device: alert where you are likely to be, now.
    Decision { alert: escalation_targets(policy, cands, &[]), escalate_later }
}

/// The apps an escalation alerts, minus the ones that alerted already.
pub fn escalation_targets(policy: &NotifyPolicy, cands: &[Candidate], alerted: &[String]) -> Vec<String> {
    let wanting: Vec<&Candidate> = cands.iter().filter(|c| c.capable && c.wants).collect();
    // A phone notified already (it was the device in use) still counts: no desktop pile-on.
    let phones = policy.escalate_to == EscalateTo::Phones && wanting.iter().any(|c| c.phone());
    wanting.iter().filter(|c| (!phones || c.phone()) && !alerted.iter().any(|a| a == c.id)).map(|c| c.id.to_string()).collect()
}

/// Whether an escalation that alerts `now` is through: a phone has it (or had alerted before), or
/// with `escalateTo: all` another device. Until then it waits for the next device that connects.
pub fn escalated(policy: &NotifyPolicy, cands: &[Candidate], alerted: &[String], now: &[String]) -> bool {
    let on_a_phone = cands.iter().any(|c| c.phone() && alerted.iter().chain(now).any(|a| a == c.id));
    on_a_phone || (policy.escalate_to == EscalateTo::All && !now.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn policy(route: bool, after: u32, to: EscalateTo) -> NotifyPolicy {
        NotifyPolicy { route, escalate_after_s: after, escalate_to: to }
    }

    fn p(state: PresenceState, device: DeviceKind) -> Presence {
        Presence { state, device, input_at: None, os_notifications: true, alerts: None }
    }

    fn c<'a>(id: &'a str, presence: Option<&'a Presence>) -> Candidate<'a> {
        Candidate { id, device: id, capable: true, presence, wants: true }
    }

    /// The same device, whose settings switch this notification off.
    fn off(c: Candidate) -> Candidate {
        Candidate { wants: false, ..c }
    }

    #[test]
    fn the_device_in_use_alerts_and_the_rest_escalates_later() {
        let desk = p(PresenceState::Active, DeviceKind::Desktop);
        let phone = p(PresenceState::Idle, DeviceKind::Phone);
        let laptop = p(PresenceState::Idle, DeviceKind::Desktop);
        let cands = [c("desk", Some(&desk)), c("phone", Some(&phone)), c("laptop", Some(&laptop))];
        let pol = policy(true, 300, EscalateTo::Phones);
        assert_eq!(route(&pol, true, &cands), Decision { alert: vec!["desk".into()], escalate_later: true });
        assert_eq!(route(&pol, false, &cands), Decision { alert: vec!["desk".into()], escalate_later: false }, "finished never escalates");
        assert_eq!(escalation_targets(&pol, &cands, &["desk".into()]), ["phone"]);
        let all = policy(true, 300, EscalateTo::All);
        assert_eq!(escalation_targets(&all, &cands, &["desk".into()]), ["phone", "laptop"]);
        assert_eq!(route(&policy(true, 0, EscalateTo::Phones), true, &cands).escalate_later, false, "0 s: never");
    }

    #[test]
    fn nobody_in_use_goes_to_the_phones_at_once() {
        let desk = p(PresenceState::Idle, DeviceKind::Desktop);
        let phone = p(PresenceState::Away, DeviceKind::Phone);
        let cands = [c("desk", Some(&desk)), c("phone", Some(&phone))];
        // Still escalates when unseen: the push channels for unseen notifications take it then.
        assert_eq!(route(&policy(true, 300, EscalateTo::Phones), true, &cands), Decision { alert: vec!["phone".into()], escalate_later: true });
        assert_eq!(escalation_targets(&policy(true, 300, EscalateTo::Phones), &cands, &["phone".into()]), Vec::<String>::new(), "no desktop pile-on");
        assert_eq!(route(&policy(true, 300, EscalateTo::All), true, &cands).alert, ["desk", "phone"]);
        // No phone connected: every device, also the ones that have not reported yet.
        let cands = [c("desk", Some(&desk)), c("new", None)];
        assert_eq!(route(&policy(true, 300, EscalateTo::Phones), true, &cands).alert, ["desk", "new"]);
        assert!(!route(&policy(true, 300, EscalateTo::Phones), false, &cands).escalate_later, "finished never escalates");
    }

    #[test]
    fn older_apps_and_routing_off() {
        let desk = p(PresenceState::Active, DeviceKind::Desktop);
        let old = Candidate { id: "old", device: "old", capable: false, presence: None, wants: true };
        let cands = [c("desk", Some(&desk)), old];
        assert_eq!(route(&policy(true, 60, EscalateTo::All), true, &cands).alert, ["desk"], "older apps alert on their own");
        assert_eq!(escalation_targets(&policy(true, 60, EscalateTo::All), &cands, &["desk".into()]), Vec::<String>::new());
        let idle = p(PresenceState::Idle, DeviceKind::Desktop);
        let cands = [c("a", Some(&desk)), c("b", Some(&idle))];
        assert_eq!(route(&policy(false, 60, EscalateTo::Phones), true, &cands), Decision { alert: vec!["a".into(), "b".into()], escalate_later: true }, "every device alerted; unseen pushes still wait");
        assert!(escalation_targets(&policy(false, 60, EscalateTo::Phones), &cands, &["a".into(), "b".into()]).is_empty());
    }

    #[test]
    fn an_active_phone_is_the_device_in_use() {
        let desk = p(PresenceState::Idle, DeviceKind::Desktop);
        let phone = p(PresenceState::Active, DeviceKind::Phone);
        let cands = [c("desk", Some(&desk)), c("phone", Some(&phone))];
        let pol = policy(true, 120, EscalateTo::Phones);
        assert_eq!(route(&pol, true, &cands), Decision { alert: vec!["phone".into()], escalate_later: true });
        assert!(escalation_targets(&pol, &cands, &["phone".into()]).is_empty(), "the phone had it: no desktop pile-on");
        assert_eq!(escalation_targets(&policy(true, 120, EscalateTo::All), &cands, &["phone".into()]), ["desk"]);
    }

    /// An escalation is through once a phone has it: a computer that takes it for want of one leaves
    /// it open. A computer alerts once, however often it connects.
    #[test]
    fn an_escalation_waits_for_a_phone() {
        let (desk, phone) = (p(PresenceState::Idle, DeviceKind::Desktop), p(PresenceState::Idle, DeviceKind::Phone));
        let (to_phones, to_all) = (policy(true, 300, EscalateTo::Phones), policy(true, 300, EscalateTo::All));
        let ids = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let cands = [c("desk", Some(&desk)), c("laptop", Some(&desk))];
        assert!(!escalated(&to_phones, &cands, &ids(&["desk"]), &ids(&["laptop"])));
        assert!(escalated(&to_all, &cands, &ids(&["desk"]), &ids(&["laptop"])) && !escalated(&to_all, &cands, &ids(&["desk"]), &[]));
        let cands = [c("desk", Some(&desk)), c("phone", Some(&phone))];
        assert!(escalated(&to_phones, &cands, &[], &ids(&["phone"])) && escalated(&to_phones, &cands, &ids(&["phone"]), &[]), "now, or when it came");
        let rang_on = ids(&["desk", "phone"]);
        assert_eq!(cands.map(|c| c.had(&[], &rang_on)), [true, false], "connected again");
        assert_eq!(cands.map(|c| c.had(&ids(&["phone"]), &rang_on)), [true, true]);
    }

    /// A phone alerts for what needs the user, not for a finished turn (`off`).
    #[test]
    fn a_device_whose_settings_say_no_never_alerts() {
        let (away, held) = (p(PresenceState::Idle, DeviceKind::Desktop), p(PresenceState::Idle, DeviceKind::Phone));
        let pol = policy(true, 300, EscalateTo::Phones);
        let cands = [c("desk", Some(&away)), off(c("phone", Some(&held)))];
        assert_eq!(route(&pol, false, &cands).alert, ["desk"], "the computer tells of it, as with no phone connected");
        assert_eq!(route(&policy(true, 300, EscalateTo::All), false, &cands).alert, ["desk"]);
        assert_eq!(route(&policy(false, 300, EscalateTo::Phones), false, &cands).alert, ["desk"], "without routing either");
        let using = p(PresenceState::Active, DeviceKind::Phone);
        let cands = [c("desk", Some(&away)), off(c("phone", Some(&using)))];
        assert!(route(&pol, false, &cands).alert.is_empty(), "the user is on the phone: no computer rings in its stead");
        assert_eq!(escalation_targets(&pol, &cands, &[]), ["desk"], "but what waits still finds them");
        assert!(route(&pol, false, &[off(c("phone", Some(&held)))]).alert.is_empty());
    }
}
