use std::collections::BTreeMap;
use std::fmt;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::thread;
use std::time::{Duration, Instant};

use wait_timeout::ChildExt;

#[derive(Debug)]
pub enum ProviderError {
    NotFound {
        executable: PathBuf,
    },
    SpawnFailed {
        message: String,
    },
    ExitNonzero {
        exit_code: Option<i32>,
        stdout: String,
        stderr: String,
        elapsed_ms: u64,
    },
    Timeout {
        elapsed_ms: u64,
    },
    Output(std::io::Error),
    OutputParseFailed {
        message: String,
    },
}

impl ProviderError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::NotFound { .. } => "PROVIDER_NOT_FOUND",
            Self::SpawnFailed { .. } | Self::ExitNonzero { .. } => "PROVIDER_EXIT_NONZERO",
            Self::Timeout { .. } => "PROVIDER_TIMEOUT",
            Self::Output(_) | Self::OutputParseFailed { .. } => "PROVIDER_OUTPUT_PARSE_FAILED",
        }
    }

    pub fn retryable(&self) -> bool {
        !matches!(self, Self::NotFound { .. })
    }
}

impl fmt::Display for ProviderError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotFound { executable } => {
                write!(formatter, "{} was not found.", executable.display())
            }
            Self::SpawnFailed { message } => {
                write!(formatter, "Provider process failed to start: {message}")
            }
            Self::ExitNonzero {
                exit_code,
                stdout,
                stderr,
                ..
            } => write!(
                formatter,
                "Provider exited with status {:?}: {}",
                exit_code,
                process_error_detail(stdout, stderr)
            ),
            Self::Timeout { .. } => write!(formatter, "Provider process timed out."),
            Self::Output(error) => write!(formatter, "Provider output could not be read: {error}"),
            Self::OutputParseFailed { message } => {
                write!(formatter, "Provider output could not be parsed: {message}")
            }
        }
    }
}

impl std::error::Error for ProviderError {}

#[derive(Clone, Debug)]
pub struct ProcessRequest {
    pub executable: PathBuf,
    pub args: Vec<String>,
    pub cwd: Option<PathBuf>,
    pub env: BTreeMap<String, String>,
    pub stdin: String,
    pub timeout_ms: u64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProcessOutput {
    pub stdout: String,
    pub stderr: String,
    pub elapsed_ms: u64,
}

pub fn run_process(request: ProcessRequest) -> Result<ProcessOutput, ProviderError> {
    if !request.executable.exists() {
        return Err(ProviderError::NotFound {
            executable: request.executable,
        });
    }

    let started = Instant::now();
    let mut command = Command::new(&request.executable);
    command
        .args(&request.args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env_clear()
        .envs(&request.env);

    if let Some(cwd) = &request.cwd {
        command.current_dir(cwd);
    }

    let mut child = command
        .spawn()
        .map_err(|error| ProviderError::SpawnFailed {
            message: error.to_string(),
        })?;
    // Drain both streams concurrently. A descendant can keep a pipe open
    // even after the provider exits, so all I/O shares the process deadline.
    let timeout = Duration::from_millis(request.timeout_ms);
    let remaining = || timeout.saturating_sub(started.elapsed());
    let stdout = read_pipe(child.stdout.take().expect("piped stdout"));
    let stderr = read_pipe(child.stderr.take().expect("piped stderr"));
    let mut stdin = child.stdin.take().expect("piped stdin");
    let input = request.stdin;
    let written = run_io(move || stdin.write_all(input.as_bytes()));

    let status = match child.wait_timeout(remaining()) {
        Ok(Some(status)) => status,
        result => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(match result {
                Err(error) => ProviderError::Output(error),
                _ => ProviderError::Timeout {
                    elapsed_ms: elapsed_ms(started),
                },
            });
        }
    };

    let stdout = String::from_utf8_lossy(&collect_io(stdout, started, timeout)?).into_owned();
    let stderr = String::from_utf8_lossy(&collect_io(stderr, started, timeout)?).into_owned();
    if status.success() {
        collect_io(written, started, timeout)?;
    }
    let elapsed_ms = elapsed_ms(started);
    if started.elapsed() >= timeout {
        return Err(ProviderError::Timeout { elapsed_ms });
    }
    if !status.success() {
        return Err(ProviderError::ExitNonzero {
            exit_code: status.code(),
            stdout,
            stderr,
            elapsed_ms,
        });
    }

    Ok(ProcessOutput {
        stdout,
        stderr,
        elapsed_ms,
    })
}

fn run_io<T: Send + 'static>(
    action: impl FnOnce() -> std::io::Result<T> + Send + 'static,
) -> Receiver<std::io::Result<T>> {
    let (sender, receiver) = mpsc::channel();
    thread::spawn(move || {
        let _ = sender.send(action());
    });
    receiver
}

fn read_pipe(mut pipe: impl Read + Send + 'static) -> Receiver<std::io::Result<Vec<u8>>> {
    run_io(move || {
        let mut output = Vec::new();
        pipe.read_to_end(&mut output)?;
        Ok(output)
    })
}

fn collect_io<T>(
    receiver: Receiver<std::io::Result<T>>,
    started: Instant,
    timeout: Duration,
) -> Result<T, ProviderError> {
    match receiver.recv_timeout(timeout.saturating_sub(started.elapsed())) {
        Ok(result) => result.map_err(ProviderError::Output),
        Err(RecvTimeoutError::Timeout) => Err(ProviderError::Timeout {
            elapsed_ms: elapsed_ms(started),
        }),
        Err(RecvTimeoutError::Disconnected) => Err(ProviderError::Output(std::io::Error::other(
            "Provider I/O worker stopped.",
        ))),
    }
}

fn elapsed_ms(started: Instant) -> u64 {
    started.elapsed().as_millis().try_into().unwrap_or(u64::MAX)
}

fn process_error_detail(stdout: &str, stderr: &str) -> String {
    let stderr = stderr.trim();
    if !stderr.is_empty() {
        return stderr.to_string();
    }

    stdout.trim().to_string()
}
