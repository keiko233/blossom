//! A bearer source for static-token agents.

use blossom_ws_core::{BearerSource, SensitiveHeader, SessionToken, WsError};

/// Presents one static token for every data-plane upgrade.
#[derive(Debug, Clone)]
pub struct StaticBearer(SensitiveHeader);

impl StaticBearer {
    #[must_use]
    pub fn new(header: SensitiveHeader) -> Self {
        Self(header)
    }
}

#[async_trait::async_trait]
impl BearerSource for StaticBearer {
    async fn bearer(&self) -> Result<SessionToken, WsError> {
        Ok(SessionToken {
            header: self.0.clone(),
            refresh_at: None,
            expires_at: None,
        })
    }
}
