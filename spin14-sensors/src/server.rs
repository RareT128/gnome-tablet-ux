//! Tells the shell extension about the device the moment something changes.
//!
//! One text line per event, over a Unix socket, seven numbers with a space between them:
//!   1. 1 in tablet mode, 0 in laptop mode
//!   2. how far the screen is turned, in degrees: 0 upright, 90 left edge up, 180 upside down,
//!      270 right edge up; noise while the device lies flat (field 3 close to 0)
//!   3. gravity along the screen, in g: 1 upright, 0 lying flat
//!   4. gravity out of the screen, in g: 1 lying face up, -1 face down
//!   5. turning speed in degrees per second, positive while field 2 grows; 0 while lying flat
//!   6. hinge angle in degrees: 0 shut, 180 flat, 360 folded all the way; -1 if it cannot be
//!      measured because the hinge is close to vertical
//!   7. time of the measurement, CLOCK_MONOTONIC in microseconds
//!
//! In tablet mode there is a line for each clear change, at most 100 per second. In laptop mode
//! there is one only when the mode changes.

use crate::sys::hung_up;
use std::fs;
use std::io::{self, Write};
use std::os::fd::{AsRawFd, RawFd};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};

const MAX_CLIENTS: usize = 8;

pub struct Server {
    path: PathBuf,
    listener: UnixListener,
    clients: Vec<UnixStream>,
    last: String,
}

impl Server {
    pub fn new(path: &Path) -> io::Result<Self> {
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir)?;
        }
        let _ = fs::remove_file(path);
        let listener = UnixListener::bind(path)?;
        listener.set_nonblocking(true)?;
        fs::set_permissions(path, fs::Permissions::from_mode(0o666))?;
        Ok(Self { path: path.into(), listener, clients: Vec::new(), last: String::new() })
    }

    pub fn fd(&self) -> RawFd {
        self.listener.as_raw_fd()
    }

    /// Nothing has been sent yet, so there is nothing to greet new listeners with.
    pub fn is_silent(&self) -> bool {
        self.last.is_empty()
    }

    /// A new listener gets the current state right away.
    pub fn accept(&mut self) {
        if let Ok((mut client, _)) = self.listener.accept() {
            if client.set_nonblocking(true).is_ok() && client.write_all(self.last.as_bytes()).is_ok() {
                if self.clients.len() == MAX_CLIENTS {
                    // since the last line nobody has noticed who is gone
                    self.clients.retain(|client| !hung_up(client.as_raw_fd()));
                }
                if self.clients.len() == MAX_CLIENTS {
                    self.clients.remove(0);
                }
                self.clients.push(client);
            }
        }
    }

    /// Whoever does not keep up or has left is dropped; it can always reconnect.
    pub fn send(&mut self, line: String) {
        self.clients.retain_mut(|client| client.write_all(line.as_bytes()).is_ok());
        self.last = line;
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::time::{Duration, Instant};

    fn server(name: &str) -> (PathBuf, Server) {
        let path = std::env::temp_dir().join(format!("spin14-{name}-{}.sock", std::process::id()));
        fs::write(&path, "left over from a crash").unwrap();
        let server = Server::new(&path).unwrap();
        (path, server)
    }

    fn connect(path: &Path, server: &mut Server) -> BufReader<UnixStream> {
        let client = UnixStream::connect(path).unwrap();
        client.set_read_timeout(Some(Duration::from_secs(1))).unwrap();
        server.accept();
        BufReader::new(client)
    }

    fn line(client: &mut BufReader<UnixStream>) -> String {
        let mut line = String::new();
        client.read_line(&mut line).unwrap();
        line
    }

    #[test]
    fn newcomers_are_greeted_and_the_socket_leaves_with_the_server() {
        let (path, mut server) = server("greet");
        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o666);
        let mut early = connect(&path, &mut server);
        server.send("one\n".into());
        let mut late = connect(&path, &mut server);
        server.send("two\n".into());
        assert_eq!([line(&mut early), line(&mut early)], ["one\n", "two\n"]);
        assert_eq!([line(&mut late), line(&mut late)], ["one\n", "two\n"]);
        drop(server);
        assert_eq!(line(&mut late), "");
        assert!(!path.exists());
    }

    #[test]
    fn a_client_that_does_not_read_holds_nobody_up() {
        let (path, mut server) = server("slow");
        let (_asleep, gone, mut awake) = (connect(&path, &mut server), connect(&path, &mut server), connect(&path, &mut server));
        drop(gone);
        let start = Instant::now();
        for i in 0..5000 {
            server.send(format!("{i} the usual length of a line is about fifty\n"));
            assert!(line(&mut awake).starts_with(&format!("{i} ")));
        }
        assert!(start.elapsed() < Duration::from_secs(1));
        assert_eq!(server.clients.len(), 1);
    }

    #[test]
    fn the_oldest_makes_room() {
        let (path, mut server) = server("many");
        let mut clients: Vec<_> = (0..MAX_CLIENTS + 1).map(|_| connect(&path, &mut server)).collect();
        server.send("hello\n".into());
        assert_eq!(line(&mut clients[0]), "");
        assert!(clients[1..].iter_mut().all(|client| line(client) == "hello\n"));
    }

    /// In laptop mode hours may pass between two lines, and until then nobody notices who has left.
    #[test]
    fn those_who_have_left_go_before_the_oldest() {
        let (path, mut server) = server("left");
        server.send("one\n".into());
        let mut oldest = connect(&path, &mut server);
        let mut listens_only = connect(&path, &mut server);
        listens_only.get_ref().shutdown(std::net::Shutdown::Write).unwrap();
        for i in 0..3 * MAX_CLIENTS {
            let mut visitor = connect(&path, &mut server);
            if i % 2 == 0 {
                assert_eq!(line(&mut visitor), "one\n"); // the others leave without a look
            }
        }
        server.send("two\n".into());
        assert_eq!([line(&mut oldest), line(&mut oldest)], ["one\n", "two\n"]);
        assert_eq!([line(&mut listens_only), line(&mut listens_only)], ["one\n", "two\n"]);
        assert_eq!(server.clients.len(), 2);
    }
}
