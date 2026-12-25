//! Platform-independent validation and bookkeeping for `video_export_*` sessions.
//!
//! The native encoder (Swift `AVAssetWriter` / `CGImageDestination`) only ever sees requests
//! that passed these checks, in order: sessions exist, frames arrive strictly sequentially with
//! exactly `width * height * 4` RGBA bytes, and a session that failed once cannot be resumed.

use std::{collections::HashMap, path::PathBuf};

use crate::{
    error::{Error, Result},
    models::{VideoExportStartRequest, VideoFormat},
};

pub const MAX_CONCURRENT_SESSIONS: usize = 2;
pub const MAX_TOTAL_FRAMES: u32 = 100_000;
pub const MAX_FPS: f64 = 120.0;
/// GIF frame delays are stored in 1/100 s; above 50 fps decoders clamp the delay.
pub const MAX_GIF_FPS: f64 = 50.0;

/// Largest frame edge per format. H.264 level 5.2 tops out at 4096 wide on Apple encoders;
/// HEVC hardware encoders accept up to 8192.
pub fn max_dimension(format: VideoFormat) -> u32 {
    match format {
        VideoFormat::Mp4 => 4096,
        VideoFormat::Hevc => 8192,
        VideoFormat::Gif | VideoFormat::Webp => 4096,
    }
}

pub fn validate_request(req: &VideoExportStartRequest) -> Result<()> {
    let bad = |msg: String| Err(Error::VideoExport(msg));
    let max = max_dimension(req.format);
    if req.width == 0 || req.height == 0 {
        return bad("width and height must be positive".into());
    }
    if req.width > max || req.height > max {
        return bad(format!(
            "{:?} frames are limited to {max}x{max} pixels",
            req.format
        ));
    }
    if req.format.is_video_codec() && (req.width % 2 != 0 || req.height % 2 != 0) {
        return bad(format!(
            "{:?} requires even dimensions (4:2:0 chroma), got {}x{}",
            req.format, req.width, req.height
        ));
    }
    let max_fps = if req.format == VideoFormat::Gif {
        MAX_GIF_FPS
    } else {
        MAX_FPS
    };
    if !req.fps.is_finite() || req.fps < 1.0 || req.fps > max_fps {
        return bad(format!(
            "fps must be between 1 and {max_fps}, got {}",
            req.fps
        ));
    }
    if let Some(total) = req.total_frames {
        if total == 0 || total > MAX_TOTAL_FRAMES {
            return bad(format!(
                "totalFrames must be between 1 and {MAX_TOTAL_FRAMES}"
            ));
        }
    }
    if req.suggested_name.trim().is_empty() {
        return bad("suggestedName must not be empty".into());
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq)]
pub enum SessionState {
    Active,
    Failed(String),
}

#[derive(Debug, Clone)]
pub struct VideoSession {
    pub id: String,
    pub owner: Option<String>,
    pub request: VideoExportStartRequest,
    pub next_frame: u32,
    pub state: SessionState,
    /// Hidden file the native encoder writes to.
    pub partial_path: PathBuf,
    /// Vault folder the finished file is moved into.
    pub output_dir: PathBuf,
}

impl VideoSession {
    pub fn frame_len(&self) -> usize {
        self.request.width as usize * self.request.height as usize * 4
    }

    pub fn duration_sec(&self) -> f64 {
        f64::from(self.next_frame) / self.request.fps
    }
}

#[derive(Debug, Default)]
pub struct VideoRegistry {
    sessions: HashMap<String, VideoSession>,
}

impl VideoRegistry {
    /// Registers a new session after validating the request.
    pub fn start(
        &mut self,
        request: VideoExportStartRequest,
        partial_path: PathBuf,
        output_dir: PathBuf,
    ) -> Result<VideoSession> {
        self.start_with_owner(request, partial_path, output_dir, None)
    }

    /// Registers a new session bound to an optional studio owner (`None` = Hub).
    pub fn start_with_owner(
        &mut self,
        request: VideoExportStartRequest,
        partial_path: PathBuf,
        output_dir: PathBuf,
        owner: Option<String>,
    ) -> Result<VideoSession> {
        validate_request(&request)?;
        if self.sessions.len() >= MAX_CONCURRENT_SESSIONS {
            return Err(Error::VideoExport(format!(
                "at most {MAX_CONCURRENT_SESSIONS} exports may run at once; finish or cancel one first"
            )));
        }
        let session = VideoSession {
            id: uuid::Uuid::new_v4().hyphenated().to_string(),
            owner,
            request,
            next_frame: 0,
            state: SessionState::Active,
            partial_path,
            output_dir,
        };
        self.sessions.insert(session.id.clone(), session.clone());
        Ok(session)
    }

    pub fn set_partial_path(&mut self, session_id: &str, path: PathBuf) {
        if let Some(session) = self.sessions.get_mut(session_id) {
            session.partial_path = path;
        }
    }

    pub fn get(&self, session_id: &str) -> Result<&VideoSession> {
        self.sessions
            .get(session_id)
            .ok_or_else(|| Error::VideoExport(format!("unknown export session {session_id:?}")))
    }

    /// Validates frame `frame_index` with `byte_len` RGBA bytes and reserves its slot.
    /// The caller forwards the frame to the encoder and reports failures with [`Self::fail`].
    pub fn accept_frame(
        &mut self,
        session_id: &str,
        frame_index: u32,
        byte_len: usize,
    ) -> Result<()> {
        let session = self
            .sessions
            .get_mut(session_id)
            .ok_or_else(|| Error::VideoExport(format!("unknown export session {session_id:?}")))?;
        if let SessionState::Failed(why) = &session.state {
            return Err(Error::VideoExport(format!(
                "session failed earlier: {why}; cancel it"
            )));
        }
        if frame_index != session.next_frame {
            return Err(Error::VideoExport(format!(
                "frames must be pushed in order: expected frame {}, got {frame_index}",
                session.next_frame
            )));
        }
        if let Some(total) = session.request.total_frames {
            if frame_index >= total {
                return Err(Error::VideoExport(format!(
                    "frame {frame_index} exceeds the declared totalFrames {total}"
                )));
            }
        }
        if frame_index >= MAX_TOTAL_FRAMES {
            return Err(Error::VideoExport(format!(
                "exports are limited to {MAX_TOTAL_FRAMES} frames"
            )));
        }
        let expected = session.frame_len();
        if byte_len != expected {
            return Err(Error::VideoExport(format!(
                "frame {frame_index} has {byte_len} bytes; {}x{} RGBA needs {expected}",
                session.request.width, session.request.height
            )));
        }
        session.next_frame += 1;
        Ok(())
    }

    /// Marks a session as failed (e.g. the encoder rejected a frame). Only cancel is allowed next.
    pub fn fail(&mut self, session_id: &str, reason: impl Into<String>) {
        if let Some(session) = self.sessions.get_mut(session_id) {
            session.state = SessionState::Failed(reason.into());
        }
    }

    /// Removes a session that is ready to be finalized.
    pub fn take_for_finish(&mut self, session_id: &str) -> Result<VideoSession> {
        let session = self.get(session_id)?;
        if let SessionState::Failed(why) = &session.state {
            return Err(Error::VideoExport(format!(
                "session failed earlier: {why}; cancel it"
            )));
        }
        if session.next_frame == 0 {
            return Err(Error::VideoExport(
                "cannot finish an export with no frames".into(),
            ));
        }
        Ok(self.sessions.remove(session_id).expect("checked above"))
    }

    /// Removes a session for cancellation. Unknown ids are not an error (cancel is idempotent).
    pub fn take_for_cancel(&mut self, session_id: &str) -> Option<VideoSession> {
        self.sessions.remove(session_id)
    }

    pub fn len(&self) -> usize {
        self.sessions.len()
    }

    pub fn is_empty(&self) -> bool {
        self.sessions.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req(format: VideoFormat, w: u32, h: u32, fps: f64) -> VideoExportStartRequest {
        VideoExportStartRequest {
            width: w,
            height: h,
            fps,
            format,
            suggested_name: "timelapse".into(),
            total_frames: None,
            studio_slug: None,
        }
    }

    fn start(reg: &mut VideoRegistry, r: VideoExportStartRequest) -> Result<VideoSession> {
        reg.start(
            r,
            PathBuf::from("/vault/Figures/.x.partial.mp4"),
            PathBuf::from("/vault/Figures"),
        )
    }

    #[test]
    fn request_validation() {
        assert!(validate_request(&req(VideoFormat::Mp4, 1920, 1080, 30.0)).is_ok());
        assert!(validate_request(&req(VideoFormat::Hevc, 7680, 4320, 29.97)).is_ok());
        assert!(
            validate_request(&req(VideoFormat::Gif, 301, 201, 12.0)).is_ok(),
            "GIF allows odd"
        );
        for bad in [
            req(VideoFormat::Mp4, 0, 1080, 30.0),
            req(VideoFormat::Mp4, 1921, 1080, 30.0),
            req(VideoFormat::Hevc, 1920, 1081, 30.0),
            req(VideoFormat::Mp4, 8192, 4320, 30.0),
            req(VideoFormat::Webp, 5000, 100, 30.0),
            req(VideoFormat::Mp4, 640, 480, 0.5),
            req(VideoFormat::Mp4, 640, 480, 240.0),
            req(VideoFormat::Mp4, 640, 480, f64::NAN),
            req(VideoFormat::Gif, 640, 480, 60.0),
        ] {
            assert!(
                matches!(validate_request(&bad), Err(Error::VideoExport(_))),
                "{bad:?}"
            );
        }
        let mut no_name = req(VideoFormat::Mp4, 64, 64, 30.0);
        no_name.suggested_name = "  ".into();
        assert!(validate_request(&no_name).is_err());
        let mut zero_total = req(VideoFormat::Mp4, 64, 64, 30.0);
        zero_total.total_frames = Some(0);
        assert!(validate_request(&zero_total).is_err());
    }

    #[test]
    fn frames_must_be_sequential_and_sized() {
        let mut reg = VideoRegistry::default();
        let s = start(&mut reg, req(VideoFormat::Mp4, 4, 2, 10.0)).unwrap();
        assert_eq!(s.frame_len(), 32);
        assert!(reg.accept_frame(&s.id, 1, 32).is_err(), "skipping frame 0");
        assert!(reg.accept_frame(&s.id, 0, 31).is_err(), "short frame");
        assert!(reg.accept_frame(&s.id, 0, 33).is_err(), "long frame");
        reg.accept_frame(&s.id, 0, 32).unwrap();
        assert!(reg.accept_frame(&s.id, 0, 32).is_err(), "duplicate frame");
        reg.accept_frame(&s.id, 1, 32).unwrap();
        assert!(reg.accept_frame("nope", 0, 32).is_err());
        let done = reg.take_for_finish(&s.id).unwrap();
        assert_eq!(done.next_frame, 2);
        assert!((done.duration_sec() - 0.2).abs() < 1e-9);
        assert!(reg.is_empty());
        assert!(reg.take_for_finish(&s.id).is_err(), "finish twice");
        assert!(reg.accept_frame(&s.id, 2, 32).is_err(), "push after finish");
    }

    #[test]
    fn total_frames_is_an_upper_bound() {
        let mut reg = VideoRegistry::default();
        let mut r = req(VideoFormat::Gif, 1, 1, 10.0);
        r.total_frames = Some(2);
        let s = start(&mut reg, r).unwrap();
        reg.accept_frame(&s.id, 0, 4).unwrap();
        reg.accept_frame(&s.id, 1, 4).unwrap();
        assert!(reg.accept_frame(&s.id, 2, 4).is_err());
    }

    #[test]
    fn finish_requires_frames_and_failed_sessions_only_cancel() {
        let mut reg = VideoRegistry::default();
        let s = start(&mut reg, req(VideoFormat::Mp4, 2, 2, 30.0)).unwrap();
        assert!(reg.take_for_finish(&s.id).is_err(), "no frames yet");
        assert_eq!(reg.len(), 1, "a refused finish keeps the session");
        reg.accept_frame(&s.id, 0, 16).unwrap();
        reg.fail(&s.id, "encoder rejected frame");
        assert!(reg.accept_frame(&s.id, 1, 16).is_err());
        assert!(reg.take_for_finish(&s.id).is_err());
        assert!(reg.take_for_cancel(&s.id).is_some());
        assert!(reg.take_for_cancel(&s.id).is_none(), "cancel is idempotent");
        assert!(reg.is_empty());
    }

    #[test]
    fn concurrent_session_limit() {
        let mut reg = VideoRegistry::default();
        let a = start(&mut reg, req(VideoFormat::Mp4, 2, 2, 30.0)).unwrap();
        start(&mut reg, req(VideoFormat::Gif, 2, 2, 10.0)).unwrap();
        assert!(start(&mut reg, req(VideoFormat::Mp4, 2, 2, 30.0)).is_err());
        reg.take_for_cancel(&a.id);
        assert!(start(&mut reg, req(VideoFormat::Mp4, 2, 2, 30.0)).is_ok());
        // invalid requests never occupy a slot
        let mut reg = VideoRegistry::default();
        assert!(start(&mut reg, req(VideoFormat::Mp4, 3, 3, 30.0)).is_err());
        assert!(reg.is_empty());
    }
}
