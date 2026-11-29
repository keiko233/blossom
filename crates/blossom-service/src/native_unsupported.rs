//! Inert native runtime adapter for targets without the Unix service helper.
//!
//! It mirrors the API of the Unix adapter so callers need no `cfg`, and every
//! request fails with [`ControlError`]. The agent only constructs it when
//! `--native-service-control` is set, which the installer never does here.

use std::fmt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use super::journal::{Generation, GenerationRecord, RuntimeInstance};
use super::ports::ActiveState;

#[derive(Debug)]
pub struct ControlError;

impl fmt::Display for ControlError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("native service control is only supported on Unix hosts")
    }
}

impl std::error::Error for ControlError {}

#[derive(Clone)]
pub struct NativeRuntime;

impl NativeRuntime {
    #[must_use]
    pub fn new(_socket: impl Into<PathBuf>, _release_dir: impl Into<PathBuf>) -> Self {
        Self
    }

    pub async fn committed_binary(&self) -> Result<Option<PathBuf>, ControlError> {
        Err(ControlError)
    }

    pub async fn committed_generation(&self) -> Result<Option<Generation>, ControlError> {
        Err(ControlError)
    }

    pub async fn reconcile(&self) -> Result<Option<RuntimeInstance>, ControlError> {
        Err(ControlError)
    }

    pub async fn refresh_observation(&self) {}

    pub fn active_state(&self) -> Option<ActiveState> {
        None
    }

    pub async fn runtime_instance(&self) -> Result<Option<RuntimeInstance>, ControlError> {
        Err(ControlError)
    }

    pub async fn stage_candidate_config(
        &self,
        _candidate: &Path,
    ) -> Result<GenerationRecord, ControlError> {
        Err(ControlError)
    }

    pub async fn begin_trial(
        &self,
        _candidate: GenerationRecord,
        _probation: Duration,
    ) -> Result<RuntimeInstance, ControlError> {
        Err(ControlError)
    }

    pub async fn commit_and_confirm(&self, _generation: Generation) -> Result<(), ControlError> {
        Err(ControlError)
    }

    pub async fn rollback(&self) -> Result<(), ControlError> {
        Err(ControlError)
    }

    pub async fn enable(&self) -> Result<(), ControlError> {
        Err(ControlError)
    }

    pub async fn disable(&self) -> Result<(), ControlError> {
        Err(ControlError)
    }
}
