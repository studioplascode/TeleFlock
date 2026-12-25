//! What the agent tools answer, as text for a model: short lines, the facts that matter first,
//! times both absolute (host-local) and relative. Pure functions over the host's own types.

use jiff::tz::TimeZone;
use tf_proto::model::{ActivityEvent, Agent, Column, HerdrState, Workspace};
use tf_proto::{AccountLimits, Automation, AutomationRun, AutomationRunStatus, AutomationTriggerSpec, AutomationWorktreeMode, LimitStatus, Millis, UsageInsights, UsageLive};

use crate::util::clip;

/// `3m`, `2h 05m`, `4d`: how long `ms` is.
pub fn span(ms: Millis) -> String {
    let s = (ms.max(0) / 1000) as u64;
    match s {
        0..=59 => format!("{s}s"),
        60..=3599 => format!("{}m", s / 60),
        3600..=86_399 => format!("{}h {:02}m", s / 3600, s % 3600 / 60),
        _ => format!("{}d", s / 86_400),
    }
}

/// `14:02` today, `Tue 14:02` within a week, else `2026-12-01 14:02` (host-local).
pub fn clock(at: Millis, now: Millis, tz: &TimeZone) -> String {
    let (Ok(t), Ok(n)) = (jiff::Timestamp::from_millisecond(at), jiff::Timestamp::from_millisecond(now)) else { return String::new() };
    let (t, n) = (t.to_zoned(tz.clone()), n.to_zoned(tz.clone()));
    if t.date() == n.date() {
        t.strftime("%H:%M").to_string()
    } else if (at - now).abs() < 6 * 86_400_000 {
        t.strftime("%a %H:%M").to_string()
    } else {
        t.strftime("%Y-%m-%d %H:%M").to_string()
    }
}

/// `14:02 (4m ago)` / `Tue 03:00 (in 13h 20m)`.
pub fn when(at: Millis, now: Millis, tz: &TimeZone) -> String {
    let rel = if at <= now { format!("{} ago", span(now - at)) } else { format!("in {}", span(at - now)) };
    format!("{} ({rel})", clock(at, now, tz))
}

pub fn usd(v: f64) -> String {
    if v > 0.0 && v < 0.01 { "<$0.01".into() } else { format!("${v:.2}") }
}

/// `4.5M`, `812k`, `950`.
pub fn tokens(n: u64) -> String {
    match n {
        0..=9_999 => n.to_string(),
        10_000..=999_999 => format!("{}k", n / 1000),
        _ => format!("{:.1}M", n as f64 / 1_000_000.0),
    }
}

/// An agent's context use for the board's text. omp's window for a model can be smaller than what the
/// provider really takes, so `tokens` may exceed `window` (omp's own share is then above 100 %): no
/// percentage then, only the token count, as the app's meters show it.
fn context_text(c: &tf_proto::model::ContextUsage) -> String {
    match c.window {
        0 => format!("context {} tokens (omp does not know the model's window)", tokens(c.tokens)),
        w if c.tokens > w => format!("context {} tokens (more than the {} omp lists for the model, so its window is too small there)", tokens(c.tokens), tokens(w)),
        w => format!("context {:.0}% of {}", c.pct, tokens(w)),
    }
}

/// Where an agent stands on the board, in the board's words.
pub fn column_word(a: &Agent) -> &'static str {
    if a.parked.as_ref().is_some_and(|p| p.ended.is_some()) {
        return "stopped (omp ended)";
    }
    if a.parked.is_some() {
        return "done (pane closed)";
    }
    match a.column {
        Column::Running => "working",
        Column::Needs => "needs the user",
        Column::Review => "idle, finished its turn",
        Column::Done => "done",
    }
}

fn model_of(a: &Agent) -> Option<String> {
    let m = a.omp.as_ref()?.model.as_ref()?;
    Some(format!("{}/{}", m.provider, m.id))
}

/// Where an agent works: `teleflock@fix-login`, `chat`, a folder.
pub fn place_of(a: &Agent) -> String {
    if a.chat {
        return "chat".into();
    }
    match (&a.repo, &a.branch, &a.cwd) {
        (Some(r), Some(b), _) => format!("{r}@{b}"),
        (Some(r), None, _) => r.clone(),
        (None, _, Some(c)) => c.clone(),
        _ => "?".into(),
    }
}

/// One line per agent: `- bob [needs the user, 4m] Fix the login bug · teleflock@fix-login · …`.
pub fn agent_line(a: &Agent, me: &str, now: Millis) -> String {
    let mut out = format!("- {}{} [{}, {}] {}", a.name, if a.id == me { " (you)" } else { "" }, column_word(a), span(now - a.state_since), clip(&a.title, 90));
    out.push_str(&format!(" · {}", place_of(a)));
    if let Some(m) = model_of(a) {
        out.push_str(&format!(" · {m}"));
    }
    if let Some(p) = a.omp.as_ref().and_then(|o| o.progress.as_ref()) {
        out.push_str(&format!(" · {:.0}%", p.pct));
        if let Some(s) = &p.stage {
            out.push_str(&format!(" {}", clip(s, 60)));
        }
    }
    if let Some(n) = &a.needs {
        out.push_str(&format!(" · asks: {}", clip(if n.question.is_empty() { &n.title } else { &n.question }, 100)));
    } else if a.state == HerdrState::Working
        && let Some(line) = &a.live.line
    {
        out.push_str(&format!(" · now: {}", clip(line, 80)));
    }
    if let Some(n) = &a.note {
        out.push_str(&format!(" · the user's note: {}", clip(&n.text.replace('\n', " / "), 120)));
    }
    out
}

/// The board, grouped by column (needs the user first).
pub fn board(agents: &[&Agent], me: &str, host: &str, total: usize, now: Millis) -> String {
    let noun = if total == 1 { "agent" } else { "agents" };
    if agents.is_empty() {
        return if total == 0 { format!("No agents on {host}.") } else { format!("None of the {total} {noun} on {host} match.") };
    }
    let mut out = if agents.len() == total { format!("{total} {noun} on {host}:") } else { format!("{} of {total} {noun} on {host}:", agents.len()) };
    for (col, title) in [(Column::Needs, "Needs the user"), (Column::Running, "Working"), (Column::Review, "Idle (finished a turn, waiting for review)"), (Column::Done, "Done")] {
        let here: Vec<&&Agent> = agents.iter().filter(|a| a.column == col).collect();
        if here.is_empty() {
            continue;
        }
        out.push_str(&format!("\n{title} ({}):", here.len()));
        for a in here {
            out.push('\n');
            out.push_str(&agent_line(a, me, now));
        }
    }
    out.push_str("\nMore about one: teleflock_agents <name>.");
    out
}

/// One agent in full.
pub fn agent_detail(a: &Agent, ws: Option<&Workspace>, me: &str, now: Millis, tz: &TimeZone) -> String {
    let mut out = format!("{}{} (id {}) — {} since {}", a.name, if a.id == me { " (you)" } else { "" }, a.id, column_word(a), when(a.state_since, now, tz));
    out.push_str(&format!("\nTask: {}", clip(&a.title, 300)));
    if let Some(n) = &a.note {
        out.push_str(&format!("\nThe user's note on it ({}): {}", when(n.at, now, tz), n.text.replace('\n', " / ")));
    }
    let place = if a.chat {
        format!("a chat (folder {})", a.cwd.as_deref().unwrap_or("?"))
    } else {
        let mut p = a.cwd.clone().unwrap_or_else(|| "?".into());
        if let Some(r) = &a.repo {
            p.push_str(&format!(" (repository {r}"));
            if let Some(b) = &a.branch {
                p.push_str(&format!(", branch {b}"));
            }
            if ws.is_some_and(|w| w.worktree.is_some()) {
                p.push_str(", a linked worktree");
            }
            p.push(')');
        }
        p
    };
    out.push_str(&format!("\nWhere: {place}"));
    if let Some(o) = &a.omp {
        let mut line = String::from("\nModel: ");
        line.push_str(&model_of(a).unwrap_or_else(|| "?".into()));
        if let Some(t) = o.thinking {
            line.push_str(&format!(" · thinking {}", serde_json::to_value(t).ok().and_then(|v| v.as_str().map(str::to_owned)).unwrap_or_default()));
        }
        if let Some(c) = &o.context {
            line.push_str(&format!(" · {}", context_text(c)));
        }
        if let Some(c) = &o.cost {
            line.push_str(&format!(" · spent {}", usd(c.usd)));
        }
        out.push_str(&line);
        if let Some(p) = &o.progress {
            out.push_str(&format!("\nProgress: {:.0}%{} (its own estimate, {})", p.pct, p.stage.as_ref().map(|s| format!(" — {}", clip(s, 80))).unwrap_or_default(), when(p.at, now, tz)));
        }
        if let Some(r) = &o.recap {
            out.push_str(&format!("\nRecap ({}): {}", when(r.at, now, tz), clip(&r.text, 600)));
        }
        if let Some(t) = &o.todos {
            out.push_str(&format!("\nTodos: {}/{} done{}", t.done, t.total, t.current.as_ref().map(|c| format!(", now: {}", clip(c, 100))).unwrap_or_default()));
        }
        if let Some(s) = &o.subagents
            && s.total > 0
        {
            out.push_str(&format!("\nSubagents: {} running of {}", s.live, s.total));
        }
        if let Some(j) = &o.jobs {
            out.push_str(&format!("\nBackground jobs: {} running", j.running));
        }
        if let Some(g) = &o.goal {
            out.push_str(&format!("\nGoal: {}", clip(&g.objective, 200)));
        }
        if o.queue.steering.len() + o.queue.follow_up.len() > 0 {
            out.push_str(&format!("\nQueued messages: {}", o.queue.steering.len() + o.queue.follow_up.len()));
        }
    }
    if let Some(n) = &a.needs {
        out.push_str(&format!("\nNeeds the user: {} — {}", n.title, clip(&n.question, 300)));
        if !n.options.is_empty() {
            let opts: Vec<String> = n.options.iter().map(|o| if o.recommended { format!("{} (recommended)", o.label) } else { o.label.clone() }).collect();
            out.push_str(&format!(" Options: {}", clip(&opts.join(", "), 300)));
        }
    }
    if a.state == HerdrState::Working
        && let Some(line) = &a.live.line
    {
        out.push_str(&format!("\nNow: {}", clip(line, 200)));
    }
    out.push_str(&format!("\nTurns: {}", a.turns));
    if let Some(s) = a.started_at {
        out.push_str(&format!(" · started {}", when(s, now, tz)));
    }
    out
}

/// The automations, their triggers, next runs and recent runs.
pub fn automations(list: &[Automation], runs: &[AutomationRun], tz_name: &str, now: Millis, tz: &TimeZone) -> String {
    if list.is_empty() {
        return format!("No automations on this host (times are {tz_name}). Create one with teleflock_automation create.");
    }
    let mut out = format!("{} automation{} (times are {tz_name}):", list.len(), if list.len() == 1 { "" } else { "s" });
    for a in list {
        out.push('\n');
        out.push_str(&automation_line(a, now, tz));
    }
    let recent: Vec<&AutomationRun> = runs.iter().rev().take(8).collect();
    if !recent.is_empty() {
        out.push_str("\nRecent runs (newest first):");
        for r in recent {
            let name = list.iter().find(|a| a.id == r.automation_id).map(|a| a.name.as_str()).unwrap_or("?");
            out.push('\n');
            out.push_str(&format!("- {} {name}: {}", clock(r.at, now, tz), run_words(r)));
        }
    }
    out
}

fn mode_words(a: &Automation) -> String {
    let mode = a.worktree_mode.unwrap_or(if a.worktree { AutomationWorktreeMode::PerRun } else { AutomationWorktreeMode::InPlace });
    match mode {
        AutomationWorktreeMode::PerRun => format!("a new worktree of {} each run", a.cwd),
        AutomationWorktreeMode::Dedicated => format!("its own worktree of {}", a.cwd),
        AutomationWorktreeMode::InPlace => format!("in {} itself", a.cwd),
    }
}

/// What starts an automation: its triggers joined by `; `, which no trigger's own words hold but
/// in the quoted values of a GitHub trigger's filters (`github::trigger_words`); "only Run now"
/// without one.
pub fn triggers_words(triggers: &[AutomationTriggerSpec], now: Millis, tz: &TimeZone) -> String {
    if triggers.is_empty() {
        return "only Run now".into();
    }
    let words: Vec<String> = triggers
        .iter()
        .map(|t| match t {
            AutomationTriggerSpec::Schedule { cron } => match crate::automations::preview(cron).description {
                Some(desc) => format!("`{cron}` ({desc})"),
                None => format!("`{cron}`"),
            },
            AutomationTriggerSpec::Once { at } => format!("once {}", clock(*at, now, tz)),
            AutomationTriggerSpec::Github { repo, event, actions, filters, authors } => {
                format!("GitHub: {}", crate::automations::github::trigger_words(repo.as_deref(), *event, actions, filters, authors))
            }
            AutomationTriggerSpec::Gitlab { repo, event, actions, filters, authors } => {
                format!("GitLab: {}", crate::automations::gitlab::trigger_words(repo.as_deref(), *event, actions, filters, authors))
            }
            AutomationTriggerSpec::Api {} => "tf-hostd fire".into(),
        })
        .collect();
    words.join("; ")
}

pub fn automation_line(a: &Automation, now: Millis, tz: &TimeZone) -> String {
    let mut out = format!("- {} (id {}) · {} · {} · {}", a.name, a.id, if a.enabled { "on" } else { "off" }, triggers_words(&a.triggers, now, tz), mode_words(a));
    if let Some(n) = a.next_run_at {
        out.push_str(&format!(" · next {}", when(n, now, tz)));
    }
    if let Some(m) = &a.model {
        out.push_str(&format!(" · model {m}"));
    }
    out.push_str(&format!(" · prompt: {}", clip(&a.prompt, 140)));
    if let Some(r) = &a.last_run {
        out.push_str(&format!(" · last run {}: {}", clock(r.at, now, tz), run_words(r)));
    }
    out
}

pub fn run_words(r: &AutomationRun) -> String {
    match r.status {
        AutomationRunStatus::Started => {
            let mut s = "started".to_string();
            if let Some(b) = &r.branch {
                s.push_str(&format!(" on branch {b}"));
            } else if let Some(p) = &r.path {
                s.push_str(&format!(" in {p}"));
            }
            s
        }
        AutomationRunStatus::Failed => format!("failed: {}", clip(r.error.as_deref().unwrap_or("?"), 160)),
        AutomationRunStatus::Skipped => format!("skipped: {}", clip(r.error.as_deref().unwrap_or("?"), 160)),
    }
}

/// The activity feed, newest first.
pub fn activity(events: &[ActivityEvent], more: bool, now: Millis, tz: &TimeZone) -> String {
    if events.is_empty() {
        return "Nothing in the activity feed.".into();
    }
    let mut out = format!("Activity, newest first ({}{}):", events.len(), if more { ", older ones left out" } else { "" });
    for e in events {
        let kind = serde_json::to_value(e.kind).ok().and_then(|v| v.as_str().map(str::to_owned)).unwrap_or_default();
        out.push_str(&format!("\n- {} {} · {kind} · {}", clock(e.at, now, tz), e.agent_name, clip(&e.title, 140)));
        if let Some(d) = &e.detail {
            out.push_str(&format!(" — {}", clip(d, 160)));
        }
    }
    out
}

/// Spend and tokens of a window: totals, by day, model, project, agent type and session.
pub fn usage(label: &str, i: &UsageInsights, live: Option<&UsageLive>, days: &[(String, f64, u64)], session_names: &dyn Fn(&str) -> Option<String>) -> String {
    let t = &i.totals;
    let (live_usd, live_tokens) = live.map_or((0.0, 0), |l| (l.cost_usd, l.tokens));
    let mut out = format!(
        "Spend {label}: {} · {} tokens (input {}, output {}, cache read {}, cache write {}) · {} requests{}",
        usd(t.cost_usd + live_usd),
        tokens(t.tokens + live_tokens),
        tokens(t.input),
        tokens(t.output),
        tokens(t.cache_read),
        tokens(t.cache_write),
        t.requests,
        if t.errors > 0 { format!(", {} failed", t.errors) } else { String::new() },
    );
    if live_usd > 0.0 {
        out.push_str(&format!(" (includes {} seen live, not indexed yet)", usd(live_usd)));
    }
    if t.unpriced > 0 {
        out.push_str(&format!(". {} requests have no public price (a subscription): their cost is unknown, not zero", t.unpriced));
    }
    out.push_str(". Costs are API-equivalent estimates.");
    if days.len() > 1 {
        out.push_str("\nBy day: ");
        out.push_str(&days.iter().map(|(d, c, n)| format!("{d} {} {}", usd(*c), tokens(*n))).collect::<Vec<_>>().join(" · "));
    }
    let share = |c: f64| if t.cost_usd > 0.0 { format!(" ({:.0}%)", c / t.cost_usd * 100.0) } else { String::new() };
    if !i.models.is_empty() {
        let m: Vec<String> = i.models.iter().take(6).map(|m| format!("{}/{} {}{} {}", m.provider, m.model, usd(m.stat.cost_usd), share(m.stat.cost_usd), tokens(m.stat.tokens))).collect();
        out.push_str(&format!("\nBy model: {}", m.join(" · ")));
    }
    if !i.projects.is_empty() {
        let p: Vec<String> = i
            .projects
            .iter()
            .take(6)
            .map(|p| {
                let name = if p.folder.is_empty() { "other".to_string() } else { p.cwd.clone().unwrap_or_else(|| p.folder.clone()) };
                format!("{name} {}{}", usd(p.stat.cost_usd), share(p.stat.cost_usd))
            })
            .collect();
        out.push_str(&format!("\nBy project: {}", p.join(" · ")));
    }
    if !i.agents.is_empty() {
        let a: Vec<String> = i.agents.iter().map(|k| format!("{} {}", k.key, usd(k.stat.cost_usd))).collect();
        out.push_str(&format!("\nBy agent type: {}", a.join(" · ")));
    }
    if !i.sessions.is_empty() {
        let s: Vec<String> = i
            .sessions
            .iter()
            .take(6)
            .map(|s| {
                let title = s.title.as_deref().map(|t| clip(t, 60)).unwrap_or_else(|| "untitled".into());
                let agent = s.id.as_deref().and_then(session_names).map(|n| format!(" ({n})")).unwrap_or_default();
                format!("\"{title}\"{agent} {}", usd(s.cost_usd))
            })
            .collect();
        out.push_str(&format!("\nTop sessions: {}", s.join(" · ")));
    }
    out
}

/// Subscription limits and when they reset.
pub fn limits(l: &AccountLimits, now: Millis, tz: &TimeZone) -> String {
    if l.accounts.is_empty() {
        return match &l.error {
            Some(e) => format!("Subscription limits: unknown ({}).", clip(e, 200)),
            None => "Subscription limits: no signed-in subscription accounts on this host.".into(),
        };
    }
    let mut out = String::from("Subscription limits:");
    for a in &l.accounts {
        out.push_str(&format!("\n- {} {}{}", a.provider, a.label, a.plan.as_ref().map(|p| format!(" ({p})")).unwrap_or_default()));
        if a.disabled {
            out.push_str(": disabled, the account needs a new sign-in");
            continue;
        }
        if let Some(e) = &a.error {
            out.push_str(&format!(": {}", clip(e, 160)));
            continue;
        }
        let windows: Vec<String> = a
            .windows
            .iter()
            .map(|w| {
                let used = w.used.map(|u| format!("{:.0}% used", u * 100.0)).unwrap_or_else(|| "use unknown".into());
                let status = match w.status {
                    LimitStatus::Exhausted => " (exhausted)",
                    LimitStatus::Warning => " (nearly used up)",
                    _ => "",
                };
                let reset = w.resets_at.map(|r| format!(", resets {}", when(r, now, tz))).unwrap_or_default();
                format!("{} {used}{status}{reset}", w.window.as_deref().unwrap_or(&w.label))
            })
            .collect();
        out.push_str(&format!(": {}", if windows.is_empty() { "no limit windows reported".to_string() } else { windows.join(" · ") }));
    }
    if let Some(e) = &l.error {
        out.push_str(&format!("\n(The last refresh failed: {}; these are the previous figures.)", clip(e, 160)));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spans_and_amounts_read_short() {
        assert_eq!([span(42_000), span(4 * 60_000), span(2 * 3_600_000 + 5 * 60_000), span(3 * 86_400_000)], ["42s", "4m", "2h 05m", "3d"]);
        assert_eq!([tokens(950), tokens(81_200), tokens(4_520_000)], ["950", "81k", "4.5M"]);
        assert_eq!([usd(0.0), usd(0.004), usd(12.345)], ["$0.00", "<$0.01", "$12.35"]);
    }

    #[test]
    fn context_over_omps_window_is_tokens_not_a_share() {
        use tf_proto::model::ContextUsage;
        let c = |tokens, window, pct| ContextUsage { tokens, window, pct };
        assert_eq!(context_text(&c(68_000, 272_000, 25.0)), "context 25% of 272k");
        assert_eq!(context_text(&c(272_000, 272_000, 100.0)), "context 100% of 272k");
        assert_eq!(context_text(&c(376_242, 272_000, 138.3)), "context 376k tokens (more than the 272k omp lists for the model, so its window is too small there)");
        assert_eq!(context_text(&c(12_400, 0, 0.0)), "context 12k tokens (omp does not know the model's window)");
    }

    #[test]
    fn clock_is_short_today_and_dated_further_away() {
        let tz = TimeZone::UTC;
        let now = 1_765_116_000_000; // 2025-12-07 14:00 UTC (a Sunday)
        assert_eq!(clock(now - 3_600_000, now, &tz), "13:00");
        assert_eq!(clock(now + 86_400_000, now, &tz), "Mon 14:00");
        assert_eq!(clock(now - 30 * 86_400_000, now, &tz), "2025-11-07 14:00");
        assert_eq!(when(now - 240_000, now, &tz), "13:56 (4m ago)");
        assert_eq!(when(now + 3_600_000, now, &tz), "15:00 (in 1h 00m)");
    }

    #[test]
    fn an_automation_lists_every_trigger_it_has() {
        use tf_proto::{GithubAction, GithubEvent, GithubField, GithubFilter, GithubOp, GitlabAccess};
        let tz = TimeZone::UTC;
        let now = 1_765_116_000_000; // 2025-12-07 14:00 UTC (a Sunday)
        let filter = |field, values: &[&str]| GithubFilter { field, op: GithubOp::Equals, values: values.iter().map(|v| v.to_string()).collect() };
        let triggers = [
            AutomationTriggerSpec::Schedule { cron: "0 9 * * 1-5".into() },
            AutomationTriggerSpec::Once { at: now + 86_400_000 },
            AutomationTriggerSpec::Github {
                repo: Some("demo/teleflock".into()),
                event: GithubEvent::PullRequest,
                actions: vec![GithubAction::ReadyForReview],
                filters: vec![filter(GithubField::Author, &["mara-lind"]), filter(GithubField::Reviewers, &["@me"])],
                authors: vec![],
            },
            AutomationTriggerSpec::Github { repo: None, event: GithubEvent::Issue, actions: vec![], filters: vec![], authors: vec![] },
            AutomationTriggerSpec::Api {},
            AutomationTriggerSpec::Gitlab {
                repo: Some("demo/tools/omp-plugins".into()),
                event: GithubEvent::PullRequest,
                actions: vec![GithubAction::Opened],
                filters: vec![],
                authors: vec![GitlabAccess::Maintainer, GitlabAccess::Developer],
            },
        ];
        let words = triggers_words(&triggers, now, &tz);
        let parts: Vec<&str> = words.split("; ").collect();
        assert_eq!(parts.len(), 6, "one part per trigger: {words}");
        assert!(parts[0].starts_with("`0 9 * * 1-5` ("), "{words}");
        assert_eq!(parts[1], "once Mon 14:00");
        assert_eq!(parts[2], r#"GitHub: Pull requests of demo/teleflock when ready for review, from anyone, where Author equals "mara-lind" and Reviewers equals "@me""#);
        assert_eq!(parts[3], "GitHub: Issues of the folder's GitHub repository on any action, from anyone");
        assert_eq!(parts[4], "tf-hostd fire");
        assert_eq!(parts[5], "GitLab: Merge requests of demo/tools/omp-plugins when opened, from maintainers or developers");
        assert_eq!(triggers_words(&[], now, &tz), "only Run now");
    }
}
