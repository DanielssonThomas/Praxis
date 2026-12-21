use std::io;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) struct Listener {
    pub(super) pid: u32,
    pub(super) start: u64,
}

pub(super) enum Binding {
    Pending,
    Owned(Listener),
    Conflict,
    OutsideJob,
}

// Each owner table is a DWORD count followed by fixed-size DWORD-aligned
// records. Never interpret a partial or inconsistent snapshot as a free port.
pub(super) fn rows(data: &[u32], width: usize) -> io::Result<std::slice::ChunksExact<'_, u32>> {
    let bad = || io::Error::other("the listener table is incomplete");
    let (count, records) = data.split_first().ok_or_else(bad)?;
    if width == 0 {
        return Err(bad());
    }
    let size = (*count as usize).checked_mul(width).ok_or_else(bad)?;
    Ok(records.get(..size).ok_or_else(bad)?.chunks_exact(width))
}

pub(super) fn vacant(binding: io::Result<Binding>) -> Result<(), &'static str> {
    match binding.map_err(|_| "listener_unverified")? {
        Binding::Pending => Ok(()),
        _ => Err("bind_conflict"),
    }
}

// Wait only before the first owned observation. A missing or ambiguous binding
// after ownership must fail closed even if the original process is still alive.
pub(super) fn confirm(
    prior: Option<Listener>,
    binding: io::Result<Binding>,
    exit: impl FnOnce() -> io::Result<Option<u32>>,
) -> Result<Option<Listener>, &'static str> {
    let candidate = match binding.map_err(|_| "listener_unverified")? {
        Binding::Pending => None,
        Binding::Owned(current) => {
            if prior.is_some_and(|known| known != current) {
                return Err("listener_changed");
            }
            Some(current)
        }
        Binding::Conflict | Binding::OutsideJob if prior.is_none() => return Err("bind_conflict"),
        Binding::Conflict => return Err("listener_conflict"),
        Binding::OutsideJob => return Err("listener_outside_job"),
    };
    if exit()
        .map_err(|_| "application_state_unverified")?
        .is_some()
    {
        return Err("application_stopped");
    }
    if prior.is_some() && candidate.is_none() {
        return Err("listener_missing");
    }
    Ok(candidate)
}

#[cfg(test)]
mod tests {
    use super::*;

    const OWNER: Listener = Listener { pid: 7, start: 17 };

    #[test]
    fn both_table_widths_require_all_reported_rows() {
        for width in [6, 14] {
            let mut table = vec![0; 1 + width * 2];
            assert_eq!(rows(&table, width).unwrap().len(), 0);
            table[0] = 2;
            assert_eq!(rows(&table, width).unwrap().len(), 2);
            table.pop();
            assert!(rows(&table, width).is_err());
            table[0] = u32::MAX;
            assert!(rows(&table, width).is_err());
        }
        assert!(rows(&[], 6).is_err());
        assert!(rows(&[1], 0).is_err());
    }

    #[test]
    fn only_a_confirmed_free_port_can_start() {
        assert_eq!(vacant(Ok(Binding::Pending)), Ok(()));
        for binding in [
            Binding::Conflict,
            Binding::OutsideJob,
            Binding::Owned(OWNER),
        ] {
            assert_eq!(vacant(Ok(binding)), Err("bind_conflict"));
        }
        assert_eq!(
            vacant(Err(io::Error::other("private"))),
            Err("listener_unverified")
        );
    }

    #[test]
    fn only_a_first_bind_can_wait() {
        assert_eq!(confirm(None, Ok(Binding::Pending), || Ok(None)), Ok(None));
        assert_eq!(
            confirm(Some(OWNER), Ok(Binding::Pending), || Ok(None)),
            Err("listener_missing")
        );
        for prior in [None, Some(OWNER)] {
            assert_eq!(
                confirm(prior, Ok(Binding::Pending), || Ok(Some(0))),
                Err("application_stopped")
            );
            assert_eq!(
                confirm(prior, Ok(Binding::Owned(OWNER)), || Ok(Some(1))),
                Err("application_stopped")
            );
            assert_eq!(
                confirm(prior, Ok(Binding::Owned(OWNER)), || Ok(None)),
                Ok(Some(OWNER))
            );
        }
    }

    #[test]
    fn a_reused_pid_or_changed_owned_listener_is_refused() {
        for observed in [
            Listener { start: 18, ..OWNER },
            Listener { pid: 8, ..OWNER },
        ] {
            assert_eq!(
                confirm(Some(OWNER), Ok(Binding::Owned(observed)), || Ok(None)),
                Err("listener_changed")
            );
        }
    }

    #[test]
    fn a_foreign_listener_is_never_claimed() {
        for other in [Binding::Conflict, Binding::OutsideJob] {
            assert_eq!(
                confirm(None, Ok(other), || unreachable!()),
                Err("bind_conflict")
            );
        }
        assert_eq!(
            confirm(Some(OWNER), Ok(Binding::OutsideJob), || unreachable!()),
            Err("listener_outside_job")
        );
        assert_eq!(
            confirm(Some(OWNER), Ok(Binding::Conflict), || unreachable!()),
            Err("listener_conflict")
        );
    }

    #[test]
    fn an_unavailable_observation_cannot_prove_exit_or_replacement() {
        for prior in [None, Some(OWNER)] {
            assert_eq!(
                confirm(prior, Err(io::Error::other("private")), || unreachable!()),
                Err("listener_unverified")
            );
            assert_eq!(
                confirm(prior, Ok(Binding::Pending), || Err(io::Error::other(
                    "private"
                ))),
                Err("application_state_unverified")
            );
        }
    }
}
