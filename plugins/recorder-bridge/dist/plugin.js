// JS entry for the RecorderBridge Capacitor plugin.
//
// The Longhand web app does not import this file: it has no bundler, so it talks to the native side through
// globalThis.Capacitor.Plugins.RecorderBridge, which the native bridge creates on its own. This entry exists so
// the plugin is a normal Capacitor package (for a bundled project, or for TypeScript tooling later).
//
//   start({ bitrate, segmentSeconds }) -> { startedAt }
//   pause(), resume(), stop()          -> {}
//   getStatus()                        -> { state, elapsedMs, startedAt }
//   listSegments()                     -> { segments: [{ uri, startWall, endWall, audioMs, bytes, mime, truncated }] }
//   deleteSegment({ uri })             -> {}
//   events: 'segmentClosed', 'interrupted' { reason }, 'resumed', 'level' { rms }, 'stopped'
import { registerPlugin } from '@capacitor/core';

const notInBrowser = () => {
  throw new Error('RecorderBridge is not available in the browser. Longhand uses the web recorder there.');
};

// In a browser there is nothing to bridge to; every call says so plainly instead of failing silently.
class RecorderBridgeWeb {
  async start() { notInBrowser(); }
  async pause() { notInBrowser(); }
  async resume() { notInBrowser(); }
  async stop() { notInBrowser(); }
  async getStatus() { notInBrowser(); }
  async listSegments() { notInBrowser(); }
  async deleteSegment() { notInBrowser(); }
  async addListener() { notInBrowser(); }
  async removeAllListeners() {}
}

export const RecorderBridge = registerPlugin('RecorderBridge', {
  web: () => new RecorderBridgeWeb(),
});

export default RecorderBridge;
