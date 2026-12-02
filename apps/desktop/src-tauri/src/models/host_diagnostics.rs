use serde::{Deserialize, Serialize};
use specta::Type;

// Closed types only: child output, paths, command arguments and environment never enter evidence.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) enum HostFailurePhase {
    Startup,
    Running,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize, Type)]
#[serde(rename_all = "camelCase", tag = "kind", content = "value")]
pub(crate) enum HostFailureCause {
    ExitCode(i32),
    Terminated,
    ResourcesMissing,
    RuntimePreparation,
    Spawn,
    Monitor,
    Readiness,
    Timeout,
}

impl HostFailureCause {
    pub(crate) fn message(self) -> &'static str {
        match self {
            Self::ExitCode(_) | Self::Terminated => "The local Praxis host stopped.",
            Self::ResourcesMissing => "The local Praxis host resources are missing.",
            Self::RuntimePreparation => "The local Praxis runtime could not be prepared.",
            Self::Spawn => "The local Praxis host could not start.",
            Self::Monitor => "The local Praxis host could not be monitored.",
            Self::Readiness => "The local Praxis host did not report readiness.",
            Self::Timeout => "The local Praxis host took too long to start.",
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct HostFailureRecord {
    pub(crate) unix_seconds: u32,
    pub(crate) phase: HostFailurePhase,
    pub(crate) cause: HostFailureCause,
}
