//! Scheduling priority. The Mac this runs on also builds software and runs simulators; with a load
//! of 45 on 10 cores the threads that carry input and pictures must not wait their turn.

/// Puts the calling thread in the class of what a person is waiting for.
pub fn interactive() {
    #[cfg(target_os = "macos")]
    unsafe {
        libc::pthread_set_qos_class_self_np(libc::qos_class_t::QOS_CLASS_USER_INTERACTIVE, 0);
    }
}
