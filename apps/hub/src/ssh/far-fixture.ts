import type { Fixture } from '@handspike/engine/executor/contract-suite.js';
import type { Channel } from '@handspike/engine/executor/remote/channel.js';

// Test support: the executor contract's fixture (contract-suite.ts) on a far machine. It seeds and
// inspects files through a session of its own, as the account the executor under test acts as,
// and never through that executor. The session runs one fixed Perl program, which Debian and
// macOS both ship and which behaves the same on both, where `stat`, `find`, and `mkfifo`'s GNU and
// BSD forms differ. Every path and every content travels hex-encoded on the session's input, so
// no shell reads them, and any byte, a newline included, arrives as sent.

/** The words of the fixture's command, which a session runs as its account. */
export const farFixtureCommand: readonly string[] = [
  '/usr/bin/perl',
  '-e',
  String.raw`use strict;
use warnings;
use Cwd ();
use POSIX ();
$| = 1;
binmode STDIN;
binmode STDOUT;
sub hex_of { unpack('H*', $_[0]) }
sub reply { print join(' ', @_), "\n" }
sub parents {
  my @parts = split m{/}, $_[0];
  pop @parts;
  my $d = '';
  for my $part (@parts) {
    next if $part eq '';
    $d .= "/$part";
    next if -d $d;
    mkdir $d or die "mkdir $d: $!\n";
  }
}
sub walk {
  my ($folder, $out) = @_;
  opendir(my $dh, $folder) or die "opendir $folder: $!\n";
  my @names = sort grep { $_ ne '.' && $_ ne '..' } readdir $dh;
  closedir $dh;
  for my $name (@names) {
    my $path = "$folder/$name";
    lstat $path or die "lstat $path: $!\n";
    if (-l _) {
      my $target = readlink $path;
      defined $target or die "readlink $path: $!\n";
      push @$out, $path, "link $target";
    } elsif (-d _) {
      push @$out, $path, 'folder';
      walk($path, $out);
    } elsif (-f _) {
      open(my $fh, '<:raw', $path) or die "open $path: $!\n";
      local $/;
      my $content = <$fh>;
      close $fh;
      push @$out, $path, 'file ' . (defined $content ? $content : '');
    } else {
      push @$out, $path, 'other';
    }
  }
}
my %ops = (
  home => sub { reply('ok', hex_of((getpwuid($<))[7])) },
  root => sub {
    my ($parent) = @_;
    for (1 .. 100) {
      my $root = sprintf('%s/handspike-contract-%d-%08x', $parent, $$, int(rand(4294967295)));
      if (mkdir $root, 0700) {
        mkdir "$root/fixture" or die "mkdir: $!\n";
        mkdir "$root/fixture/home" or die "mkdir: $!\n";
        return reply('ok', hex_of($root));
      }
      die "mkdir $root: $!\n" unless $! == POSIX::EEXIST();
    }
    die "no fresh name under $parent\n";
  },
  file => sub {
    my ($path, $content) = @_;
    parents($path);
    open(my $fh, '>:raw', $path) or die "open $path: $!\n";
    print {$fh} $content or die "write $path: $!\n";
    close $fh or die "close $path: $!\n";
    reply('ok');
  },
  dir => sub { parents("$_[0]/-"); reply('ok') },
  link => sub {
    parents($_[0]);
    symlink($_[1], $_[0]) or die "symlink $_[0]: $!\n";
    reply('ok');
  },
  hardlink => sub {
    parents($_[0]);
    link($_[1], $_[0]) or die "link $_[0]: $!\n";
    reply('ok');
  },
  fifo => sub {
    parents($_[0]);
    POSIX::mkfifo($_[0], 0666) or die "mkfifo $_[0]: $!\n";
    reply('ok');
  },
  exists => sub { reply('ok', hex_of(lstat($_[0]) ? 'yes' : 'no')) },
  realpath => sub {
    my $real = Cwd::abs_path($_[0]);
    defined $real or die "realpath $_[0]: $!\n";
    reply('ok', hex_of($real));
  },
  snapshot => sub {
    my @out;
    walk($_[0], \@out);
    reply('ok', map { hex_of($_) } @out);
  },
  remove => sub {
    system('rm', '-r', '--', $_[0]) == 0 or die "rm -r $_[0] failed\n";
    reply('ok');
  },
);
while (my $line = <STDIN>) {
  chomp $line;
  my ($op, @fields) = split / /, $line, -1;
  my @values = map { pack('H*', $_) } @fields;
  my $run = defined $op ? $ops{$op} : undef;
  eval { die "unknown request\n" unless $run; $run->(@values); 1 } or reply('err', hex_of("$@"));
}
`,
];

/** The far fixture, with the step that removes its root. */
export type FarFixture = Fixture & {
  /** The fixture's root, a new folder on the far machine. */
  root: string;
  /** Removes the root, then ends the session. */
  remove: () => Promise<void>;
};

const hexOf = (text: string): string => Buffer.from(text, 'utf8').toString('hex');
const textOf = (hex: string): string => Buffer.from(hex, 'hex').toString('utf8');

/**
 * The fixture over a session that runs `farFixtureCommand`. Its root is a new folder in `parent`,
 * or in the account's home when `parent` is omitted, and `accountHome` is the account's home as
 * the machine's account database gives it.
 */
export async function farFixture(channel: Channel, parent?: string): Promise<FarFixture> {
  const lines = channel.lines[Symbol.asyncIterator]();
  let turn: Promise<unknown> = Promise.resolve();

  /** Sends one request and answers its values; one request runs at a time. */
  const request = (op: string, ...values: string[]): Promise<string[]> => {
    const answer = (async () => {
      await turn.catch(() => undefined);
      channel.send([op, ...values.map(hexOf)].join(' '));
      const next = await lines.next();
      if (next.done === true) {
        throw new Error(`The far fixture's session ended before it answered ${op}.`);
      }
      const [status, ...fields] = next.value.split(' ');
      const decoded = fields.map(textOf);
      if (status !== 'ok') {
        throw new Error(`The far fixture could not ${op}: ${decoded.join(' ').trim()}`);
      }
      return decoded;
    })();
    turn = answer;
    return answer;
  };
  const one = async (op: string, ...values: string[]): Promise<string> => {
    const [value] = await request(op, ...values);
    if (value === undefined) {
      throw new Error(`The far fixture answered ${op} with no value.`);
    }
    return value;
  };

  const accountHome = await one('home');
  const root = await one('root', parent ?? accountHome);
  const home = `${root}/fixture/home`;
  const at = (path: string): string => `${home}/${path}`;
  return {
    accountHome,
    at,
    dir: async (path) => {
      await request('dir', at(path));
    },
    exists: async (path) => (await one('exists', at(path))) === 'yes',
    fifo: async (path) => {
      await request('fifo', at(path));
    },
    file: async (path, content) => {
      await request('file', at(path), content);
    },
    hardLink: async (path, existing) => {
      await request('hardlink', at(path), at(existing));
    },
    home,
    link: async (path, target) => {
      await request('link', at(path), target);
    },
    realPath: async (absolute) => one('realpath', absolute),
    remove: async () => {
      try {
        await request('remove', root);
      } finally {
        channel.end();
      }
    },
    root,
    snapshot: async () => {
      const fields = await request('snapshot', root);
      const out: Record<string, string> = {};
      for (let i = 0; i + 1 < fields.length; i += 2) {
        out[fields[i] ?? ''] = fields[i + 1] ?? '';
      }
      return out;
    },
  };
}
