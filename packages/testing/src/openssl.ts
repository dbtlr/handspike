/**
 * Runs the real `openssl` of the machine the tests run on, with `args`, writing `input` to its
 * standard input. It has the shape of the `RunOpenssl` that `@handspike/service/hub-identity.js`
 * takes, for the tests and the test rig that make a Hub's trust anchor and serving certificates.
 */
export async function runOpenssl(
  args: readonly string[],
  input: string,
): Promise<{ readonly ok: boolean; readonly stdout: string; readonly stderr: string }> {
  const child = Bun.spawn(['openssl', ...args], {
    stderr: 'pipe',
    stdin: Buffer.from(input),
    stdout: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { ok: code === 0, stderr, stdout };
}
