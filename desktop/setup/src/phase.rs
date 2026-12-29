//! Where the deployment stands. Kept apart from the Windows calls so it is tested everywhere.
use std::sync::atomic::{AtomicU8, Ordering::SeqCst};

pub const IDLE: u8 = 0;
pub const DEPLOY: u8 = 1;
pub const CANCEL: u8 = 2;
pub const COMMIT: u8 = 3;
pub const READY: u8 = 4;
/// The app is repaired and committed, but the kept runtime did not answer. Only the health
/// check is left, so a retry runs that alone and never installs anything again.
pub const UNHEALTHY: u8 = 5;
pub static PHASE: AtomicU8 = AtomicU8::new(IDLE);

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Done {
    Fresh,
    Repaired,
    /// Committed, see [`UNHEALTHY`].
    Unhealthy,
}

/// The last step of a repair, once the app is in place. Setup is `COMMIT` meanwhile, so a second
/// attempt cannot start and closing the window waits.
pub fn confirm(phase: &AtomicU8, healthy: impl FnOnce() -> bool) -> Done {
    phase.store(COMMIT, SeqCst);
    let ok = healthy();
    phase.store(if ok { READY } else { UNHEALTHY }, SeqCst);
    if ok {
        Done::Repaired
    } else {
        Done::Unhealthy
    }
}

/// A retry after an unconfirmed repair. None when there is none to retry.
pub fn recheck(phase: &AtomicU8, healthy: impl FnOnce() -> bool) -> Option<Done> {
    phase
        .compare_exchange(UNHEALTHY, COMMIT, SeqCst, SeqCst)
        .ok()?;
    Some(confirm(phase, healthy))
}

/// Ask a running deployment to stop. True when setup can close now.
pub fn cancel(phase: &AtomicU8) -> bool {
    let _ = phase.compare_exchange(DEPLOY, CANCEL, SeqCst, SeqCst);
    matches!(phase.load(SeqCst), IDLE | READY | UNHEALTHY)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_repair_whose_runtime_recovers_completes_on_retry_without_restarting_setup() {
        let phase = AtomicU8::new(COMMIT);
        assert_eq!(confirm(&phase, || false), Done::Unhealthy);
        assert!(cancel(&phase), "setup can be closed instead");
        // Still down: it stays retryable, and nothing else can start while the check runs.
        let again = recheck(&phase, || {
            assert_eq!(recheck(&phase, || true), None);
            assert!(!cancel(&phase));
            false
        });
        assert_eq!(again, Some(Done::Unhealthy));
        assert_eq!(recheck(&phase, || true), Some(Done::Repaired));
        assert_eq!(phase.load(SeqCst), READY);
        assert_eq!(recheck(&phase, || true), None, "nothing left to retry");
    }

    #[test]
    fn a_first_attempt_is_never_taken_for_a_retry() {
        let phase = AtomicU8::new(IDLE);
        assert_eq!(recheck(&phase, || panic!("no health check")), None);
        assert_eq!(phase.load(SeqCst), IDLE);
    }
}
