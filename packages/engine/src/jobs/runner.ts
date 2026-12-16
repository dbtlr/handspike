import { childPath } from '../executor/path.js';
import type { JobInput } from './schema.js';

// The scheduler has no Agent process or credentials. Ship the small supervisor as data
// with each installation. Perl and its core modules are available on both supported OSes.
export function renderRunner(
  input: JobInput,
  installation: string,
  directory: string,
  home: string,
) {
  const { name, job } = input;
  if (!job) {
    throw new Error('No command for a retired job');
  }
  const log = job.log.startsWith('~/') ? childPath(home, job.log.slice(2)) : job.log;
  // Encode all operator strings as bytes. No part of an argument becomes Perl code.
  const text = (value: string) => `pack('H*','${Buffer.from(value).toString('hex')}')`;
  const list = (values: string[]) => `[${values.map(text).join(',')}]`;
  const schedule =
    'at' in job.schedule
      ? `at=>${list(job.schedule.at)},weekdays=>${list(job.schedule.weekdays ?? [])}`
      : `everyMinutes=>${String(job.schedule.everyMinutes)}`;
  const config = [
    `name=>${text(name)}`,
    `installation=>${text(installation)}`,
    `directory=>${text(directory)}`,
    `command=>${text(job.command)}`,
    `args=>${list(job.args)}`,
    `log=>${text(log)}`,
    `catchUp=>${Number(job.catchUp)}`,
    `schedule=>{${schedule}}`,
  ].join(',');
  return String.raw`use strict;
use warnings;
use Fcntl qw(:DEFAULT :flock);
use POSIX qw(strftime mktime tzset);
use IO::Handle;
my $cfg = {CONFIG_HEX};
my $dir = $cfg->{directory};
exit 0 unless -f "$dir/enabled";
sysopen my $journal, "$dir/events.jsonl", O_RDWR | O_APPEND | O_NOFOLLOW or die "job journal unavailable";
flock($journal, LOCK_EX | LOCK_NB) or exit 0;
open my $flag, '<', "$dir/enabled" or exit 0;
my $installed = <$flag>;
close $flag;
sub stamp { strftime('%Y-%m-%dT%H:%M:%S.000Z', gmtime($_[0])) }
sub epoch {
 my ($y,$m,$d,$h,$min,$s) = $_[0] =~ /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)/;
 die "invalid job time" unless defined $s;
 my $instant;
 {
   local $ENV{TZ}='UTC0';
   tzset();
   $instant=mktime($s,$min,$h,$d,$m-1,$y-1900,0,0,0);
 }
 tzset();
 return $instant;
}
sub record {
 my ($due,$event,%details) = @_;
 # All strings here are identifiers, fixed event names or timestamps.
 my $line=sprintf('{"name":"%s","installation":"%s","scheduledAt":"%s","event":"%s"',
   $cfg->{name},$cfg->{installation},stamp($due),$event);
 for my $key(qw(startedAt finishedAt exitCode signal)){
   next unless exists $details{$key};
   $line.=sprintf($key=~/At$/ ? ',"%s":"%s"' : ',"%s":%d',$key,$details{$key});
 }
 $line.="}\n";
 syswrite($journal,$line)==length($line) && $journal->sync or die "cannot record job";
}
my $schedule=$cfg->{schedule};
my %at=map {$_=>1} @{$schedule->{at} // []};
my %days=map {$_=>1} @{$schedule->{weekdays} // []};
my @week=qw(sun mon tue wed thu fri sat);
sub due {
 my $time=shift;
 my @t=localtime($time);
 if(my $interval=$schedule->{everyMinutes}){
   return 0 if $t[1] % $interval;
 } else {
   return 0 unless $at{sprintf('%02d:%02d',$t[2],$t[1])};
   return 0 if %days && !$days{$week[$t[6]]};
 }
 # When clocks move back, the old UTC offset maps this wall minute to an
 # earlier instant. Check the actual earlier minute before dropping a trigger.
 my $wall=strftime('%Y-%m-%dT%H:%M:%S',@t);
 my $prior=$time-86400;
 my $earlier=$prior+epoch($wall)-epoch(strftime('%Y-%m-%dT%H:%M:%S',localtime($prior)));
 return $earlier>=$time || strftime('%Y-%m-%dT%H:%M:%S',localtime($earlier)) ne $wall;
}
sub overlaps {
 my ($from,$end)=@_;
 for(my $t=($from-$from%60)+60;$t<=$end;$t+=60){
   record($t,'overlap') if due($t);
 }
}
# A stop can fall between any two synced records. Look back through the
# trailing skips for the finish that proves which times were occupied.
sub previous_finish {
 my ($tail,$offset)=@_;
 while(1){
   my @lines=split(/\n/,$tail);
   my $prefix=$offset ? shift(@lines) : '';
   for my $line(reverse @lines){
     next if $line =~ /"event":"overlap"/;
     return $line =~ /"finishedAt":"([^"]+)"/ ? epoch($1) : undef;
   }
   return undef unless $offset;
   my $length=$offset>2048?2048:$offset;
   $offset-=$length;
   sysseek($journal,$offset,0) or die "job history unavailable";
   sysread($journal,my $chunk,$length)==$length or die "short job history";
   $tail=$chunk.$prefix;
 }
}
my $cursor=epoch($installed);
my $size=-s $journal;
if($size){
 # Each event is bounded. Read older blocks only for a long series of skips.
 my $offset=$size>2048?$size-2048:0;
 sysseek($journal,$offset,0) or die "job history unavailable";
 sysread($journal,my $tail,$size-$offset)==$size-$offset or die "short job history";
 # A short write cannot have committed a start. Only the incomplete suffix
 # is discarded under the journal lock. A complete start still needs an outcome.
 if(substr($tail,-1) ne "\n"){
   my $keep=rindex($tail,"\n")+1;
   die "invalid job history" if !$keep && $offset;
   truncate($journal,$offset+$keep) && $journal->sync or die "cannot repair job history";
   $tail=substr($tail,0,$keep);
 }
 if(length $tail){
   my ($line)=$tail =~ /([^\n]+)\n\z/;
   die "invalid job history" unless defined $line;
   my ($at)=$line =~ /"scheduledAt":"([^"]+)"/;
   $cursor=epoch($at);
   if($line =~ /"event":"started","startedAt":"([0-9T:.-]+Z)"/){
     record($cursor,'unknown',startedAt=>$1);
   } else {
     my $end=previous_finish($tail,$offset);
     if(defined $end && $end>$cursor){
       overlaps($cursor,$end);
       $cursor=$end;
     }
   }
 }
}
my $now=time();
my $pending;
for(my $t=($cursor-$cursor%60)+60;$t<=$now;$t+=60){
 next unless due($t);
 record($pending,'missed') if defined $pending;
 $pending=$t;
}
exit 0 unless defined $pending;
if(!$cfg->{catchUp} && $now-$pending>=60){
 record($pending,'missed');
 exit 0;
}
exit 0 unless -f "$dir/enabled";
my $started=stamp($now);
record($pending,'started',startedAt=>$started);
my $pid=fork();
if(defined($pid) && !$pid){
 open STDIN,'<','/dev/null' or POSIX::_exit(126);
 sysopen STDOUT,$cfg->{log},O_WRONLY|O_CREAT|O_APPEND|O_NOFOLLOW|O_NONBLOCK,0600 or POSIX::_exit(126);
 -f STDOUT or POSIX::_exit(126);
 open STDERR,'>&',STDOUT or POSIX::_exit(126);
 my @args=($cfg->{command},@{$cfg->{args}});
 exec {$args[0]} @args or POSIX::_exit(127);
}
my $status=defined($pid) && waitpid($pid,0)==$pid ? $? : 126<<8;
my $end=time();
my $signal=$status&127;
record($pending,$status?'failed':'completed',startedAt=>$started,finishedAt=>stamp($end),
   $signal?(signal=>$signal):(exitCode=>$status>>8));
overlaps($now,$end);
`.replace('CONFIG_HEX', config);
}
