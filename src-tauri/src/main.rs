// No console window at all: in debug builds the node's tracing subscriber
// attaches a console layer whenever stdout is a terminal, which floods the
// launching terminal with DEBUG lines. The trace journal + freenet.log remain
// the logging surfaces on every platform.
#![cfg_attr(all(windows, not(test)), windows_subsystem = "windows")]
// The MSVC linker prints "Creating library … .dll.lib and … .dll.exp" for the
// contract cdylib dependencies; Rust surfaces stdout as a warning by default.
// It is informational noise, not a defect — keep the build log readable.
#![allow(linker_messages)]

fn main() {
    entei_lib::run()
}
