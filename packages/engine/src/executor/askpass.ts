// The Agent runs on Debian and macOS. Their system Perl can read a Unix
// socket's peer PID on both, including when the Agent is a standalone build.
// No script or socket holds the password. Use relative socket names because
// the home directory alone can exceed the kernel's socket path limit.
export const askpass = String.raw`#!/usr/bin/perl -T
use strict;
use Socket;
$0 =~ m{^(/.+)/ask$}s or exit 1;
chdir $1 or exit 1;
socket(my $s, AF_UNIX, SOCK_STREAM, 0) or exit 1;
connect($s, sockaddr_un('socket')) or exit 1;
my $line = <$s>;
defined $line or exit 1;
print $line;
`;

// The supervisor consumes exactly one line before starting the program.
// The child inherits only its own input. The server dies with the invocation,
// refuses a direct helper call, and only answers once per sudo process.
export const superviseSudo = String.raw`
use strict;
use Socket;
use POSIX qw(WNOHANG);
my $owner = getppid;
my ($directory, $validate, @command) = map { /^(.*)$/s; $1 } @ARGV;
my $password = '';
while (sysread(STDIN, my $byte, 1) == 1) {
  $password .= $byte;
  last if $byte eq "\n";
}
exit 125 unless $password =~ /\n$/;
my $pid = fork();
exit 125 unless defined $pid;
if (!$pid) {
  # Wait for the supervisor to bind before sudo can launch askpass.
  for (1..500) {
    last if -S "$directory/socket";
    select undef, undef, undef, 0.01;
  }
  exit 125 unless -S "$directory/socket";
  my ($path) = $ENV{PATH} =~ /^(.*)$/s;
  $ENV{PATH} = '/usr/bin:/bin';
  delete @ENV{qw(IFS CDPATH ENV BASH_ENV)};
  exec {'/usr/bin/env'} '/usr/bin/env', "PATH=$path", @command;
  exit 125;
}
$ENV{PATH} = '/usr/bin:/bin';
delete @ENV{qw(IFS CDPATH ENV BASH_ENV)};
$SIG{TERM} = sub { kill 'TERM', $pid; };
$SIG{PIPE} = 'IGNORE';
chdir $directory or exit 125;
socket(my $listener, AF_UNIX, SOCK_STREAM, 0) or exit 125;
bind($listener, sockaddr_un('socket')) or exit 125;
listen($listener, 8) or exit 125;

sub process_info {
  my ($who) = @_;
  open my $ps, '-|', '/bin/ps', '-p', $who, '-o', 'ppid=,uid=,comm=' or return;
  my $row = <$ps> // '';
  close $ps;
  return $row =~ /^\s*(\d+)\s+(\d+)\s+(.+)$/;
}
sub requester {
  my ($socket) = @_;
  # LOCAL_PEERPID (Darwin), SO_PEERCRED (Linux).
  my $cred = $^O eq 'darwin' ? getsockopt($socket, 0, 2) : getsockopt($socket, SOL_SOCKET, 17);
  return unless defined $cred && length($cred) >= 4;
  my ($peer) = unpack('i', $cred) =~ /^(\d+)$/;
  return unless $peer;
  my ($sudo, $uid) = process_info($peer);
  return unless $sudo && $uid == $<;
  my ($ancestor, $root, $name) = process_info($sudo);
  return unless $ancestor && !$root && $name =~ m{^(?:/usr/bin/)?sudo$};
  return $sudo if $sudo == $pid;
  for (1..64) {
    return $sudo if $ancestor == $pid;
    last if !$ancestor || $ancestor == 1 || $ancestor == $$;
    ($ancestor) = process_info($ancestor);
  }
  return;
}
my %served;
my $mask = '';
vec($mask, fileno($listener), 1) = 1;
while (waitpid($pid, WNOHANG) == 0) {
  if (getppid != $owner || !-f 'ask' || !-S 'socket') {
    kill 'TERM', $pid;
    exit 125;
  }
  my $ready = $mask;
  next unless select($ready, undef, undef, 0.02) > 0;
  accept(my $client, $listener) or next;
  my $sudo = requester($client);
  next unless $sudo && !$served{$sudo} && (!$validate || !%served);
  next unless getppid == $owner && -f 'ask' && -S 'socket' && kill(0, $pid);
  $served{$sudo} = 1;
  if (syswrite($client, $password) == length $password && $validate) {
    open my $mark, '>', 'answered' or exit 125;
    close $mark;
  }
}
exit (($? & 127) ? 128 + ($? & 127) : $? >> 8);
`;
