//! Credit-based flow control for one tunnel direction pair.
//!
//! Each side starts with [`WINDOW_BYTES`](crate::wire::WINDOW_BYTES) of send
//! credit. A sender spends credit on every binary payload byte and stops
//! sending at zero; it never drops data or closes the tunnel because the peer
//! is slow. A receiver returns credit with `tunnel.credit` only after the
//! bytes were written onward, so at most one window per direction is ever
//! buffered. Sending more than the granted credit, or granting more than a
//! window, is a protocol violation.

/// A credit accounting violation by the peer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("peer violated tunnel flow control")]
pub(crate) struct FlowViolation;

/// Credit this side may still spend sending to the peer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct SendCredit {
    window: u32,
    available: u32,
}

impl SendCredit {
    #[must_use]
    pub(crate) fn new(window: u32) -> Self {
        Self {
            window,
            available: window,
        }
    }

    /// Bytes that may be sent now, capped at one frame.
    #[must_use]
    pub(crate) fn sendable(&self, max_frame: usize) -> usize {
        usize::try_from(self.available).map_or(max_frame, |available| available.min(max_frame))
    }

    /// Records `sent` payload bytes. Callers never send more than
    /// [`Self::sendable`].
    pub(crate) fn spend(&mut self, sent: usize) {
        let sent = u32::try_from(sent).expect("a frame never exceeds the u32 window");
        self.available = self
            .available
            .checked_sub(sent)
            .expect("callers never send more than the available credit");
    }

    /// Applies a peer grant. A zero grant, or one that would exceed the
    /// window, means the peer's accounting is broken.
    pub(crate) fn grant(&mut self, bytes: u32) -> Result<(), FlowViolation> {
        let next = self.available.checked_add(bytes).ok_or(FlowViolation)?;
        if bytes == 0 || next > self.window {
            return Err(FlowViolation);
        }
        self.available = next;
        Ok(())
    }
}

/// Bytes the peer has sent that this side has not yet credited back.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct ReceiveWindow {
    window: u32,
    threshold: u32,
    /// Received and not yet returned as credit (buffered or consumed).
    outstanding: u32,
    /// Written onward and waiting to be returned as credit.
    consumed: u32,
}

impl ReceiveWindow {
    #[must_use]
    pub(crate) fn new(window: u32, threshold: u32) -> Self {
        Self {
            window,
            threshold: threshold.clamp(1, window),
            outstanding: 0,
            consumed: 0,
        }
    }

    /// Admits `received` payload bytes, or reports that the peer overran the
    /// credit it was granted.
    pub(crate) fn accept(&mut self, received: usize) -> Result<(), FlowViolation> {
        let received = u32::try_from(received).map_err(|_| FlowViolation)?;
        let next = self
            .outstanding
            .checked_add(received)
            .ok_or(FlowViolation)?;
        if next > self.window {
            return Err(FlowViolation);
        }
        self.outstanding = next;
        Ok(())
    }

    /// Records bytes written onward and returns the grant to send, if enough
    /// has accumulated.
    #[must_use]
    pub(crate) fn consumed(&mut self, written: usize) -> Option<u32> {
        let written = u32::try_from(written).unwrap_or(u32::MAX);
        self.consumed = self.consumed.saturating_add(written).min(self.outstanding);
        if self.consumed < self.threshold {
            return None;
        }
        let grant = self.consumed;
        self.outstanding -= grant;
        self.consumed = 0;
        Some(grant)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sending_stops_at_zero_credit_and_resumes_on_grant() {
        let mut credit = SendCredit::new(64);
        assert_eq!(credit.sendable(32), 32);
        credit.spend(32);
        credit.spend(32);
        assert_eq!(credit.sendable(32), 0);
        credit.grant(16).unwrap();
        assert_eq!(credit.sendable(32), 16);
    }

    #[test]
    fn grants_beyond_the_window_or_of_zero_are_violations() {
        let mut credit = SendCredit::new(64);
        assert_eq!(credit.grant(1), Err(FlowViolation));
        credit.spend(10);
        assert_eq!(credit.grant(0), Err(FlowViolation));
        assert_eq!(credit.grant(11), Err(FlowViolation));
        assert_eq!(credit.grant(u32::MAX), Err(FlowViolation));
        credit.grant(10).unwrap();
        assert_eq!(credit.sendable(usize::MAX), 64);
    }

    #[test]
    fn receiving_more_than_the_window_is_a_violation() {
        let mut window = ReceiveWindow::new(64, 16);
        window.accept(64).unwrap();
        assert_eq!(window.accept(1), Err(FlowViolation));
    }

    #[test]
    fn credit_returns_only_after_bytes_are_consumed_past_the_threshold() {
        let mut window = ReceiveWindow::new(64, 16);
        window.accept(40).unwrap();
        assert_eq!(window.consumed(10), None);
        assert_eq!(window.consumed(10), Some(20));
        // 20 bytes are back with the peer, so 44 more fit.
        window.accept(44).unwrap();
        assert_eq!(window.accept(1), Err(FlowViolation));
        assert_eq!(window.consumed(64), Some(64));
        window.accept(64).unwrap();
    }

    #[test]
    fn a_full_window_always_reaches_the_threshold_so_the_peer_never_stalls() {
        let mut window = ReceiveWindow::new(64, 64);
        window.accept(64).unwrap();
        let mut granted = 0;
        for _ in 0..8 {
            if let Some(grant) = window.consumed(8) {
                granted += grant;
            }
        }
        assert_eq!(granted, 64);
    }
}
