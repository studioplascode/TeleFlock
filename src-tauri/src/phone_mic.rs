//! The Android app's microphone for the on-device speech engine (docs/architecture.md §6.16
//! "Microphone"): tf-dictation's capture runs in Kotlin (`Microphone.kt`: `AudioRecord` with the
//! voice recognition source), started and stopped through the plugin over JNI, its 16-bit PCM fed
//! back into tf-dictation's microphone hub under the capture's id. Set up before the builder, so
//! a capture never finds it missing.

use tauri_plugin_teleflock_android::{MicFeed, MicRefusal, set_mic_sink, start_mic, stop_mic};
use tf_dictation::{VoiceError, mic};

struct PhoneMic;

impl mic::ExternalMic for PhoneMic {
    fn start(&self, id: u64) -> Result<(), VoiceError> {
        start_mic(id).map_err(|refusal| match refusal {
            MicRefusal::Permission(why) => VoiceError::Permission(why),
            MicRefusal::Background(why) => {
                log::info!("phone mic: capture {id} refused: {why}");
                VoiceError::Background
            }
            MicRefusal::Device(why) => VoiceError::NoDevice(why),
        })
    }

    fn stop(&self, id: u64) {
        if let Err(e) = stop_mic(id) {
            log::warn!("phone mic: stopping capture {id}: {e}");
        }
    }
}

pub fn install() {
    mic::set_external(Box::new(PhoneMic));
    set_mic_sink(|feed| match feed {
        MicFeed::Audio { id, rate, samples } => mic::external_audio(id, rate, samples),
        MicFeed::Ended { id, error } => {
            if let Some(e) = &error {
                log::warn!("phone mic: capture {id} ended: {e}");
            }
            mic::external_ended(id, error);
        }
    });
}
