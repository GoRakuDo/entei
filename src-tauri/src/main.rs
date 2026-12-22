// No console window at all: in debug builds the node's tracing subscriber
// attaches a console layer whenever stdout is a terminal, which floods the
// launching terminal with DEBUG lines. The trace journal + freenet.log remain
// the logging surfaces on every platform.
#![cfg_attr(all(windows, not(test)), windows_subsystem = "windows")]

fn main() {
    entei_lib::run()
}
