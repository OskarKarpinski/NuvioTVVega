import * as React from 'react';
import {act, render, waitFor} from '@testing-library/react-native';
import {App, isMainWebviewDocument} from '../src/App';
import NuvioMediaProxy from '../src/turbo-modules/nuviomediaproxy';

jest.mock('@amazon-devices/webview', () => ({
  WebView: 'WebView',
}));

jest.mock('@amazon-devices/react-native-w3cmedia', () => ({
  Video: 'Video',
}));

jest.mock('../src/turbo-modules/nuviomediaproxy', () => ({
  __esModule: true,
  default: {
    startProxy: jest.fn((config) => ({
      localUrl: `http://127.0.0.1:9999/live/test-${config.generation}.ts`,
      state: 'ready',
      phase: 'ready',
      playbackGeneration: config.generation,
      generationInFlight: config.generation,
      segmentDone: 1,
    })),
    preparePlayback: jest.fn((config) => ({
      localUrl: `http://127.0.0.1:9999/live/test-${config.generation}.ts`,
      state: 'ready',
      phase: 'ready',
      playbackGeneration: config.generation,
      generationInFlight: config.generation,
      segmentDone: 1,
    })),
    stopProxy: jest.fn(() => true),
    proxyStatus: jest.fn(() => ({
      state: 'ready',
      phase: 'ready',
      bytesWritten: 0,
      exitCode: 0,
      error: '',
      log: '',
      playbackGeneration: 1,
      generationInFlight: 1,
      segmentDone: 1,
      endOfStream: 0,
      sourceDurationSec: 3600,
      audioTracks: '[]',
    })),
    readProxyLog: jest.fn(() => ''),
  },
}));

jest.mock('@amazon-devices/react-native-kepler', () => ({
  usePreventHideSplashScreen: jest.fn(),
  useHideSplashScreenCallback: jest.fn(() => jest.fn()),
  BackHandler: {exitApp: jest.fn()},
  Dimensions: {get: () => ({width: 1920, height: 1080})},
  StyleSheet: {absoluteFillObject: {}, create: (styles: unknown) => styles},
  View: 'View',
}));

const openDirect = async () => {
  const rendered = render(<App />);
  const webView = rendered.UNSAFE_getByType('WebView' as any);
  await act(async () => {
    webView.props.onMessage({
      nativeEvent: {
        data: JSON.stringify({
          type: 'NUVIO_VEGA_PLAYER',
          action: 'open',
          url: 'https://example.test/video.mkv',
          headers: {Referer: 'https://example.test'},
        }),
      },
    });
  });
  return {rendered, webView};
};

describe('App', () => {
  beforeEach(() => {
    (NuvioMediaProxy.startProxy as jest.Mock).mockClear();
    (NuvioMediaProxy.preparePlayback as jest.Mock).mockClear();
    (NuvioMediaProxy.stopProxy as jest.Mock).mockClear();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('renders without crashing', () => {
    const {toJSON} = render(<App />);
    expect(toJSON()).toBeTruthy();
  });

  it('starts with direct native playback and does not launch ffmpeg', async () => {
    const {rendered} = await openDirect();
    const video = rendered.UNSAFE_getByType('Video' as any);
    expect(String(video.props.src)).toBe('https://example.test/video.mkv');
    expect(NuvioMediaProxy.startProxy).not.toHaveBeenCalled();
    rendered.unmount();
  });

  it('seeks directly without rebuilding a proxy segment', async () => {
    const {rendered, webView} = await openDirect();
    await waitFor(() => expect(rendered.UNSAFE_getByType('Video' as any)).toBeTruthy());
    await act(async () => {
      webView.props.onMessage({
        nativeEvent: {
          data: JSON.stringify({
            type: 'NUVIO_VEGA_PLAYER',
            action: 'seek',
            positionMs: 420000,
          }),
        },
      });
    });
    expect(NuvioMediaProxy.preparePlayback).not.toHaveBeenCalled();
    expect(NuvioMediaProxy.startProxy).not.toHaveBeenCalled();
    rendered.unmount();
  });

  it('uses only audio remux when direct playback fails, and mounts its local stream', async () => {
    const proxyStatus = NuvioMediaProxy.proxyStatus as jest.Mock;
    const startProxy = NuvioMediaProxy.startProxy as jest.Mock;
    proxyStatus.mockImplementation(() => {
      const call = startProxy.mock.calls[startProxy.mock.calls.length - 1];
      return {
        state: 'ready',
        phase: 'ready',
        bytesWritten: 0,
        exitCode: 0,
        error: '',
        log: '',
        playbackGeneration: call ? call[0].generation : 1,
        generationInFlight: call ? call[0].generation : 1,
        segmentDone: 1,
        endOfStream: 0,
        audioTracks: '[]',
      };
    });
    const {rendered} = await openDirect();
    const video = rendered.UNSAFE_getByType('Video' as any);

    await act(async () => {
      video.props.onError({target: {error: {code: 4, message: 'unsupported audio'}}});
    });

    await waitFor(() => expect(startProxy).toHaveBeenCalledTimes(1));
    const config = startProxy.mock.calls[0][0];
    expect(config.url).toBe('https://example.test/video.mkv');
    expect(config.headers).toContain('Referer');
    await waitFor(() => {
      const localVideo = rendered.UNSAFE_getByType('Video' as any);
      expect(String(localVideo.props.src)).toMatch(/^http:\/\/127\.0\.0\.1:/);
    });
    rendered.unmount();
  });

  it('does not retry in a loop when the audio remux also fails', async () => {
    const {rendered} = await openDirect();
    const video = rendered.UNSAFE_getByType('Video' as any);
    await act(async () => {
      video.props.onError({target: {error: {code: 4, message: 'audio'}}});
    });
    await waitFor(() => expect(NuvioMediaProxy.startProxy).toHaveBeenCalledTimes(1));
    const localVideo = rendered.UNSAFE_getByType('Video' as any);
    await act(async () => {
      localVideo.props.onError({target: {error: {code: 4, message: 'video'}}});
    });
    expect(NuvioMediaProxy.startProxy).toHaveBeenCalledTimes(1);
    rendered.unmount();
  });

  it('treats only the app document as a WebView load failure', () => {
    expect(isMainWebviewDocument('file:///pkg/assets/web/index.html')).toBe(true);
    expect(isMainWebviewDocument('file:///pkg/assets/web/index.html?v=2')).toBe(true);
    expect(isMainWebviewDocument(undefined)).toBe(true);
    expect(isMainWebviewDocument('')).toBe(true);
    expect(
      isMainWebviewDocument('https://image.tmdb.org/t/p/w780/poster.jpg'),
    ).toBe(false);
    expect(isMainWebviewDocument('file:///pkg/assets/web/app.bundle.js')).toBe(false);
  });
});
