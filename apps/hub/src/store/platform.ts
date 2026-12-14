/**
 * The platform the Hub's process runs on, for the one thing the store needs it for: how to flush
 * its key file and trust file to the media (`@handspike/service/durable.js`). That must be the
 * real machine's, never a host's a test stands in, because on darwin the flush calls into
 * `libSystem`. So this module reads it from the process, where every other module asks the host.
 */
export const flushPlatform: NodeJS.Platform = process.platform;
