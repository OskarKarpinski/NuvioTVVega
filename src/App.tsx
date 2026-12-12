import {WebView} from '@amazon-devices/webview';
import * as React from 'react';
import {useCallback, useRef, useState} from 'react';
import {BackHandler, Dimensions, Pressable, StyleSheet, Text, View} from 'react-native';
import {
  useHideSplashScreenCallback,
  usePreventHideSplashScreen,
} from '@amazon-devices/react-native-kepler';
import {Video} from '@amazon-devices/react-native-w3cmedia';
import NuvioMediaProxy, {
  MediaProxyStatus,
} from './turbo-modules/nuviomediaproxy';
import {formatProxyHeaders} from './mediaSourceProbe';
import {nativeStrings} from './nativeStrings';
import {
  SslErrorData,
  WebViewErrorEvent,
  WebViewHttpErrorEvent,
  WebViewMessageEvent,
  WebViewNavigationEvent,
} from '@amazon-devices/webview/dist/types/WebViewTypes';

const INJECTED_PRELOAD_JS = `
  (function () {
    window.__NUVIO_PLATFORM__ = "vega";
    window.__NUVIO_VEGA_EVENT_QUEUE__ = window.__NUVIO_VEGA_EVENT_QUEUE__ || [];
    window.__NUVIO_VEGA_DELIVER_EVENT__ = function (eventObj) {
      var bridge = window.__NUVIO_VEGA_PLAYER__;
      if (bridge && typeof bridge._handleNativeEvent === "function") {
        try {
          bridge._handleNativeEvent(eventObj);
          return true;
        } catch (error) {
          window.__NUVIO_VEGA_EVENT_QUEUE__.push({event: eventObj, error: String(error)});
        }
      } else {
        window.__NUVIO_VEGA_EVENT_QUEUE__.push({event: eventObj});
      }
      if (window.__NUVIO_VEGA_EVENT_QUEUE__.length > 20) {
        window.__NUVIO_VEGA_EVENT_QUEUE__.shift();
      }
      return false;
    };
    window.__NUVIO_VEGA_DRAIN_EVENTS__ = function () {
      var queue = window.__NUVIO_VEGA_EVENT_QUEUE__ || [];
      window.__NUVIO_VEGA_EVENT_QUEUE__ = [];
      queue.forEach(function (entry) {
        if (!entry || !entry.event) return;
        try { window.__NUVIO_VEGA_DELIVER_EVENT__(entry.event); } catch (_) {}
      });
      return true;
    };
  })();
  true;
`;

const {width: WINDOW_WIDTH, height: WINDOW_HEIGHT} = Dimensions.get('window');
const NATIVE_TEXT = nativeStrings();

const NATIVE_PREROLL_TIMEOUT_MS = 20000;
const PROGRESS_STALL_MS = 25000;
const STATUS_POLL_MS = 100;
const LOG_POLL_MS = 1500;
const PROGRESS_LOG_MS = 5000;
const MAX_NATIVE_LOGS = 40;
const MAX_PROXY_LOG_CHARS = 8000;
const WEBVIEW_MAIN_URL = 'file:///pkg/assets/web/index.html';
// Keep the previous local file alive until the native pipeline has opened its
// replacement. Renaming a file that is still open is safe on Linux, but this
// avoids racing a remount with cleanup.
const PROXY_RETIRE_DELAY_MS = 8000;
// ffmpeg exits cleanly with an empty file when the requested source position
// is at or past the end of the stream. That is a normal EOF, not a failure.
const END_OF_STREAM_ERROR = 'END_OF_STREAM';
const WAIT_CANCELLED = 'Playback preparation cancelled';
const SUPERSEDED = 'Segment build superseded';
// Start building the following bounded segment early enough that the native
// remount at the boundary costs only a few frames. The native side caps each
// segment at 160 MiB, regardless of how many minutes that represents.
const PREPARE_NEXT_AHEAD_SEC = 60;

type AudioTrackMetadata = {
  index: number;
  language: string;
  title: string;
  sourceCodec: string;
  sourceChannels: string;
  sampleRate: number;
  default: boolean;
};

type RebuildOptions = {
  audioTrackIndex?: number;
  audioTrackCount?: number;
  notifySeeked?: boolean;
  /** Retry from the preroll watchdog must keep its one-shot flag armed. */
  keepPrerollRetry?: boolean;
  previousAudioTrackIndex?: number;
  previousAudioTrackCount?: number;
};

/**
 * WebView onError/onHttpError also fires for failed subresources (poster images,
 * thumbnails, fonts). Those are not playback failures: only the app document
 * loading problem should be escalated to the player error screen.
 */
export const isMainWebviewDocument = (url?: string | null): boolean => {
  if (!url) {
    return true;
  }
  const normalized = url.split(/[?#]/)[0];
  return normalized === WEBVIEW_MAIN_URL || normalized === 'about:blank';
};

export const App = () => {
  const webRef = useRef<any>(null);
  const videoRef = useRef<any>(null);
  const [videoUrl, setVideoUrl] = useState<string>('');
  const [sourcePendingToken, setSourcePendingToken] = useState<number>(0);
  const [playbackKey, setPlaybackKey] = useState<number>(0);
  const [showCaptions, setShowCaptions] = useState<boolean>(true);
  const [autoplay, setAutoplay] = useState<boolean>(true);
  const [webviewFailed, setWebviewFailed] = useState<string | null>(null);
  const [nativeVideoRect, setNativeVideoRect] = useState({
    x: 0,
    y: 0,
    width: WINDOW_WIDTH || 1920,
    height: WINDOW_HEIGHT || 1080,
  });

  // There is exactly one proxy session per source. Each ffmpeg run fetches one
  // bounded segment from the network into a complete local MKV. <Video> only
  // ever sees a finished file:// MKV, never a growing file and never the URL.
  // Seeks and audio changes rebuild a segment from the new source position;
  // the previous segment is unlinked by the native rename before the remount.
  const proxySessionRef = useRef<string | null>(null);
  const lastProxySessionRef = useRef<string | null>(null);
  const localUrlRef = useRef<string>('');
  const segmentEndSecRef = useRef<number>(0);
  const preparedNextRef = useRef<{
    localUrl: string;
    generation: number;
    startSec: number;
  } | null>(null);
  const nextPrepInFlightRef = useRef<boolean>(false);
  const endOfStreamRef = useRef<boolean>(false);
  const proxyPollRef = useRef<any>(null);
  const audioSignatureRef = useRef<string>('');
  const proxyAudioMetadataRef = useRef<AudioTrackMetadata[]>([]);
  const retiredProxyTimersRef = useRef<any[]>([]);
  const pendingSeekSecRef = useRef<number | null>(null);
  const proxyLogTailRef = useRef<string>('');
  const playbackGenerationRef = useRef<number>(0);
  /** Last generation issued by any build; stale continuations are ignored. */
  const latestGenerationRef = useRef<number>(0);
  const waiterCancellersRef = useRef<Set<() => void>>(new Set());
  const mountedRef = useRef<boolean>(true);
  const prerollRetryRef = useRef<boolean>(false);
  const nativeErrorCountRef = useRef<number>(0);
  const isSwitchingRef = useRef<boolean>(false);

  const sourceUrlRef = useRef<string>('');
  const sourceHeadersRef = useRef<Record<string, string> | null>(null);
  const selectedAudioTrackRef = useRef<number>(-1);
  const selectedTextTrackRef = useRef<number>(-1);
  const audioTrackCountRef = useRef<number>(0);
  // ffmpeg resets timestamps to zero for every rebuilt playback file, so all
  // times reported to the web UI are offset by the requested source position.
  const sourceBaseTimeRef = useRef<number>(0);
  // The bounded local segment is shorter than the movie. ffmpeg reports the
  // real input duration so the seek bar and progress tracking stay correct.
  const sourceDurationSecRef = useRef<number>(0);
  const pendingSourceRef = useRef<{
    url: string;
    headers: Record<string, string> | null;
    generation: number;
  } | null>(null);
  const sourceGenerationRef = useRef<number>(0);
  const prerollWatchdogRef = useRef<any>(null);
  const hasPlayedOrCanPlayRef = useRef<boolean>(false);
  const nativeLogsRef = useRef<Array<string>>([]);
  usePreventHideSplashScreen();
  const hideSplashScreenCallback = useHideSplashScreenCallback();

  const pushNativeLog = useCallback((tag: string, detail?: string) => {
    try {
      const target = videoRef.current;
      const rs = target?.readyState ?? '-';
      const ns = target?.networkState ?? '-';
      const ts = new Date().toISOString().slice(11, 23);
      const entry = `${ts} [${tag}] rs=${rs} ns=${ns}${
        detail ? ` ${detail}` : ''
      }`;
      console.info(`[VegaPlayer] ${entry}`);
      const logs = nativeLogsRef.current;
      logs.push(entry);
      if (logs.length > MAX_NATIVE_LOGS) {
        logs.splice(0, logs.length - MAX_NATIVE_LOGS);
      }
    } catch (_) {
      // Diagnostics must never break playback.
    }
  }, []);

  const captureProxyLog = useCallback(() => {
    const sessionId = proxySessionRef.current || lastProxySessionRef.current;
    if (!sessionId) {
      return;
    }
    try {
      const log = NuvioMediaProxy.readProxyLog(sessionId);
      if (log) {
        proxyLogTailRef.current = log.slice(-MAX_PROXY_LOG_CHARS);
      }
    } catch (err: any) {
      console.warn('[VegaPlayer] readProxyLog failed:', err);
    }
  }, []);

  const stopProxyPolling = useCallback(() => {
    if (proxyPollRef.current) {
      clearInterval(proxyPollRef.current);
      proxyPollRef.current = null;
    }
  }, []);

  const stopProxyPlayback = useCallback(
    (delayMs: number = 0) => {
      stopProxyPolling();
      const sessionId = proxySessionRef.current;
      proxySessionRef.current = null;
      if (sessionId) {
        lastProxySessionRef.current = sessionId;
        captureProxyLog();
        pushNativeLog('proxy_stopped', `session=${sessionId} delay=${delayMs}`);
        const retire = () => {
          retiredProxyTimersRef.current = retiredProxyTimersRef.current.filter(
            (item) => item !== timer,
          );
          try {
            NuvioMediaProxy.stopProxy(sessionId);
          } catch (err: any) {
            console.warn('[VegaPlayer] stopProxy failed:', err);
          }
        };
        const timer = delayMs > 0 ? setTimeout(retire, delayMs) : null;
        if (timer) {
          retiredProxyTimersRef.current.push(timer);
        } else {
          retire();
        }
      }
    },
    [captureProxyLog, pushNativeLog, stopProxyPolling],
  );

  const sendEventToWeb = useCallback((eventObj: any) => {
    try {
      const serialized = JSON.stringify(eventObj);
      const script = `try { window.__NUVIO_VEGA_DELIVER_EVENT__ && window.__NUVIO_VEGA_DELIVER_EVENT__(${serialized}); } catch(_) {}; true;`;
      if (webRef.current?.injectJavaScript) {
        webRef.current.injectJavaScript(script);
      }
    } catch (e) {
      console.warn('[Vega] sendEventToWeb error:', e);
    }
  }, []);

  const extractAudioTracks = useCallback((selectedIndex?: number) => {
    const tracks: Array<{
      index: number;
      id: string;
      kind: string;
      label: string;
      language: string;
      enabled: boolean;
      title: string;
      codec: string;
      sourceCodec: string;
      sourceChannels: string;
      sampleRate: number;
    }> = [];
    try {
      const list = videoRef.current?.audioTracks;
      const metadata = proxyAudioMetadataRef.current;
      const nativeCount =
        list && typeof list.length === 'number' ? list.length : 0;
      const count = Math.max(nativeCount, metadata.length);
      const requested =
        typeof selectedIndex === 'number' && selectedIndex >= 0
          ? selectedIndex
          : selectedAudioTrackRef.current;
      const defaultIndex = metadata.find((item) => item.default)?.index ?? -1;
      for (let i = 0; i < count; i++) {
        const item = nativeCount > 0 ? list[i] : null;
        const meta = metadata[i];
        if (!item && !meta) {
          continue;
        }
        const enabled =
          requested >= 0
            ? i === requested
            : defaultIndex >= 0
            ? i === defaultIndex
            : Boolean(item?.enabled);
        tracks.push({
          index: i,
          id: item?.id || String(i),
          kind: item?.kind || 'main',
          label:
            meta?.title ||
            item?.label ||
            meta?.language ||
            item?.language ||
            `Track ${i + 1}`,
          language: meta?.language || item?.language || 'und',
          enabled,
          title: meta?.title || item?.label || '',
          codec: 'opus',
          sourceCodec: meta?.sourceCodec || '',
          sourceChannels: meta?.sourceChannels || '',
          sampleRate: meta?.sampleRate || 0,
        });
      }
    } catch (e) {
      console.warn('[Vega] extractAudioTracks error:', e);
    }
    return tracks;
  }, []);

  const extractTextTracks = useCallback(() => {
    const tracks: Array<{
      index: number;
      label: string;
      language: string;
      mode: string;
    }> = [];
    try {
      const list = videoRef.current?.textTracks;
      if (list && typeof list.length === 'number') {
        for (let i = 0; i < list.length; i++) {
          const item = list[i];
          if (item) {
            tracks.push({
              index: i,
              label: item.label || item.language || `Subtitle ${i + 1}`,
              language: item.language || 'und',
              mode: item.mode || 'disabled',
            });
          }
        }
      }
    } catch (e) {
      console.warn('[Vega] extractTextTracks error:', e);
    }
    return tracks;
  }, []);

  const readAudioMetadata = useCallback((raw?: string | null) => {
    if (!raw) {
      return;
    }
    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        return;
      }
      const metadata: AudioTrackMetadata[] = parsed
        .filter((item) => item && typeof item.index === 'number')
        .map((item: any, ordinal: number) => ({
          index: Number.isFinite(item.index) ? item.index : ordinal,
          language: typeof item.language === 'string' ? item.language : '',
          title: typeof item.title === 'string' ? item.title : '',
          sourceCodec:
            typeof item.sourceCodec === 'string' ? item.sourceCodec : '',
          sourceChannels:
            typeof item.sourceChannels === 'string' ? item.sourceChannels : '',
          sampleRate: Number(item.sampleRate) || 0,
          default: Boolean(item.default),
        }));
      if (metadata.length) {
        proxyAudioMetadataRef.current = metadata;
      }
    } catch (err) {
      console.warn('[VegaPlayer] audio metadata parse failed:', err);
    }
  }, []);

  const sendAudioTracks = useCallback(() => {
    const audioTracks = extractAudioTracks();
    const signature = JSON.stringify(audioTracks);
    if (signature === audioSignatureRef.current) {
      return;
    }
    audioSignatureRef.current = signature;
    sendEventToWeb({
      name: 'audiotracks',
      audioTracks,
      textTracks: extractTextTracks(),
    });
  }, [extractAudioTracks, extractTextTracks, sendEventToWeb]);

  /** Only unrecoverable failures reach the web player's error screen. */
  const forwardNativeError = useCallback(
    (
      reason: string,
      message: string,
      code: number = 4,
      extra: Record<string, any> = {},
    ) => {
      const target = videoRef.current;
      pushNativeLog('fatalError', `${reason}: ${message}`);
      sendEventToWeb({
        name: 'error',
        error: message,
        code,
        details: {
          reason,
          message,
          code,
          readyState: target?.readyState ?? 0,
          networkState: target?.networkState ?? 0,
          duration: target?.duration ?? 0,
          audioTracks: extractAudioTracks(),
          textTracks: extractTextTracks(),
          diagnosticLogs: [...nativeLogsRef.current],
          proxyLog: proxyLogTailRef.current,
          sourceUrl: sourceUrlRef.current,
          ...extra,
        },
      });
    },
    [extractAudioTracks, extractTextTracks, pushNativeLog, sendEventToWeb],
  );

  /**
   * Play/pause/rate and metadata calls are best-effort control messages. A TV
   * WebView often throws when the native player is between states; that alone
   * does not make the movie unwatchable, so it is logged but never escalated.
   */
  const logControlFailure = useCallback(
    (action: string, err: any) => {
      const message =
        err?.message || err?.name || String(err || `${action} failed`);
      pushNativeLog('control_skipped', `${action}: ${message}`);
    },
    [pushNativeLog],
  );

  const applySelectedTextTrack = useCallback(() => {
    const index = selectedTextTrackRef.current;
    const list = videoRef.current?.textTracks;
    if (!list || typeof list.length !== 'number') {
      return;
    }
    try {
      for (let i = 0; i < list.length; i++) {
        if (list[i]) {
          list[i].mode = i === index ? 'showing' : 'disabled';
        }
      }
    } catch (err: any) {
      logControlFailure('applySelectedTextTrack', err);
    }
  }, [logControlFailure]);

  const reportedTime = useCallback(() => {
    const value = Number(videoRef.current?.currentTime ?? 0);
    return Number.isFinite(value)
      ? sourceBaseTimeRef.current + Math.max(0, value)
      : sourceBaseTimeRef.current;
  }, []);

  const reportedDuration = useCallback(() => {
    if (sourceDurationSecRef.current > 0) {
      return sourceDurationSecRef.current;
    }
    const value = Number(videoRef.current?.duration ?? 0);
    if (!Number.isFinite(value) || value <= 0) {
      return 0;
    }
    return sourceBaseTimeRef.current + value;
  }, []);

  const clearPrerollWatchdog = useCallback(() => {
    if (prerollWatchdogRef.current) {
      clearTimeout(prerollWatchdogRef.current);
      prerollWatchdogRef.current = null;
    }
  }, []);

  const readStatus = useCallback(
    (sessionId: string): MediaProxyStatus | null => {
      try {
        const status = NuvioMediaProxy.proxyStatus(sessionId);
        readAudioMetadata(status?.audioTracks);
        const durationSec = Number(status?.sourceDurationSec ?? 0);
        if (Number.isFinite(durationSec) && durationSec > 0) {
          sourceDurationSecRef.current = durationSec;
        }
        if (status?.log) {
          proxyLogTailRef.current = status.log.slice(-MAX_PROXY_LOG_CHARS);
        }
        return status;
      } catch (err: any) {
        console.warn('[VegaPlayer] proxyStatus failed:', err);
        return null;
      }
    },
    [readAudioMetadata],
  );

  /**
   * Waits for one complete bounded segment. Progress is measured from the
   * in-flight temp file, so a slow network is never mistaken for a failure.
   * Only a stalled download or a clean EOF is reported to the caller.
   */
  const waitForPlaybackReady = useCallback(
    (sessionId: string, generation: number) =>
      new Promise<MediaProxyStatus>((resolve, reject) => {
        let timer: any = null;
        let lastProgressAt = Date.now();
        let lastPhase = '';
        let lastBytes = -1;
        let settled = false;
        let cancel: () => void = () => {};

        const finish = (callback: (value: any) => void, value: any) => {
          if (settled) {
            return;
          }
          settled = true;
          waiterCancellersRef.current.delete(cancel);
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          callback(value);
        };
        cancel = () => finish(reject, new Error(WAIT_CANCELLED));
        waiterCancellersRef.current.add(cancel);

        const tick = () => {
          const status = readStatus(sessionId);
          if (!status) {
            finish(reject, new Error('Local media proxy is unavailable'));
            return;
          }
          if (status.state === 'missing') {
            finish(reject, new Error('Local media session was stopped'));
            return;
          }
          const phase = String(status.phase || status.state || '');
          const bytes = Number(status.bytesWritten || 0);
          if (phase !== lastPhase || bytes > lastBytes) {
            lastPhase = phase;
            lastBytes = bytes;
            lastProgressAt = Date.now();
          }
          if (status.error) {
            captureProxyLog();
            finish(reject, new Error(status.error));
            return;
          }
          const buildDone =
            Number(status.segmentDone ?? 0) === 1 &&
            Number(status.generationInFlight ?? -1) === generation;
          if (buildDone) {
            if (
              status.state === 'ready' &&
              Number(status.playbackGeneration ?? 0) === generation
            ) {
              finish(resolve, status);
              return;
            }
            captureProxyLog();
            finish(
              reject,
              new Error(
                Number(status.endOfStream ?? 0) === 1
                  ? END_OF_STREAM_ERROR
                  : status.playbackDiagnostic || 'Segment build failed',
              ),
            );
            return;
          }
          const inFlight = Number(status.generationInFlight ?? -1);
          if (
            Number(status.segmentDone ?? 0) === 1 &&
            inFlight >= 0 &&
            inFlight !== generation
          ) {
            // A newer seek/audio change replaced this build. It is not an
            // error: the caller that requested it owns the outcome.
            finish(reject, new Error(SUPERSEDED));
            return;
          }
          if (
            status.state === 'ready' &&
            Number(status.playbackGeneration ?? 0) === generation
          ) {
            finish(resolve, status);
            return;
          }
          if (Date.now() - lastProgressAt > PROGRESS_STALL_MS) {
            captureProxyLog();
            finish(
              reject,
              new Error(
                `Local media preparation stalled in ${
                  phase || 'unknown'
                } phase`,
              ),
            );
            return;
          }
          timer = setTimeout(tick, STATUS_POLL_MS);
        };
        tick();
      }),
    [captureProxyLog, readStatus],
  );

  const cancelAllWaiters = useCallback(() => {
    const cancellers = [...waiterCancellersRef.current];
    waiterCancellersRef.current.clear();
    cancellers.forEach((cancel) => cancel());
  }, []);

  const startPrerollWatchdog = useCallback(
    (url: string) => {
      clearPrerollWatchdog();
      prerollWatchdogRef.current = setTimeout(() => {
        prerollWatchdogRef.current = null;
        if (!mountedRef.current || hasPlayedOrCanPlayRef.current) {
          return;
        }
        const target = videoRef.current;
        pushNativeLog(
          'preroll_timeout',
          `dur=${target?.duration ?? '-'} audio=${
            extractAudioTracks().length
          } retry=${prerollRetryRef.current}`,
        );
        // The first timeout is treated as a pipeline hiccup: rebuild the
        // segment and remount once before showing any error to the user.
        if (!prerollRetryRef.current && proxySessionRef.current) {
          prerollRetryRef.current = true;
          restartPlaybackAtRef.current(sourceBaseTimeRef.current, {
            keepPrerollRetry: true,
          });
          return;
        }
        captureProxyLog();
        forwardNativeError(
          'native-preroll-timeout',
          'Vega native player could not render the local file',
          4,
          {
            url,
            readyState: Number(target?.readyState ?? 0),
            networkState: Number(target?.networkState ?? 0),
            duration: Number(target?.duration ?? 0),
            audioTracks: extractAudioTracks(),
            textTracks: extractTextTracks(),
            proxyLog: proxyLogTailRef.current,
          },
        );
      }, NATIVE_PREROLL_TIMEOUT_MS);
    },
    [
      captureProxyLog,
      clearPrerollWatchdog,
      extractAudioTracks,
      extractTextTracks,
      forwardNativeError,
      pushNativeLog,
    ],
  );

  const startProxySession = useCallback(
    (
      url: string,
      headers: Record<string, string> | null,
      startTimeSec: number,
      generation: number,
      audioTrackIndex: number,
      audioTrackCount: number,
    ) => {
      const sessionId = `nuvio-${Date.now()}-${generation}-${Math.random()
        .toString(36)
        .slice(2, 8)}`;
      pushNativeLog(
        'proxy_start',
        `time=${startTimeSec.toFixed(1)} headers=${Object.keys(
          headers || {},
        ).join(',')} audio=${audioTrackIndex}/${audioTrackCount}`,
      );
      const result = NuvioMediaProxy.startProxy({
        sessionId,
        url,
        headers: formatProxyHeaders(headers),
        startTimeSec,
        audioTrackIndex,
        audioTrackCount,
        generation,
      });
      if (result?.error) {
        throw new Error(result.error);
      }
      if (!result?.localUrl) {
        throw new Error('Remuxer did not return a local URL');
      }
      if (generation !== sourceGenerationRef.current) {
        NuvioMediaProxy.stopProxy(sessionId);
        return null;
      }
      proxySessionRef.current = sessionId;
      lastProxySessionRef.current = sessionId;
      localUrlRef.current = result.localUrl;
      pushNativeLog('segment_started', `url=${result.localUrl}`);
      return {sessionId, localUrl: result.localUrl};
    },
    [pushNativeLog],
  );

  const startStatusPolling = useCallback(
    (sessionId: string, generation: number) => {
      stopProxyPolling();
      let lastProgressLogAt = 0;
      proxyPollRef.current = setInterval(() => {
        if (
          generation !== sourceGenerationRef.current ||
          sessionId !== proxySessionRef.current
        ) {
          stopProxyPolling();
          return;
        }
        const status = readStatus(sessionId);
        const now = Date.now();
        if (status && now - lastProgressLogAt >= PROGRESS_LOG_MS) {
          lastProgressLogAt = now;
          pushNativeLog(
            'segment_progress',
            `phase=${status.phase || status.state || '-'} bytes=${
              status.bytesWritten ?? '-'
            } done=${status.segmentDone ?? '-'} gen=${
              status.generationInFlight ?? '-'
            }`,
          );
        }
        sendAudioTracks();
      }, LOG_POLL_MS);
    },
    [pushNativeLog, readStatus, sendAudioTracks, stopProxyPolling],
  );

  const mountPlaybackFile = useCallback(
    (localUrl: string) => {
      hasPlayedOrCanPlayRef.current = false;
      audioSignatureRef.current = '';
      isSwitchingRef.current = false;
      setPlaybackKey((prev) => prev + 1);
      setVideoUrl(localUrl);
      startPrerollWatchdog(localUrl);
      sendAudioTracks();
    },
    [sendAudioTracks, startPrerollWatchdog],
  );

  /** Builds one segment without touching the mounted native player. */
  const buildSegment = useCallback(
    async (
      sessionId: string,
      timeSec: number,
      generation: number,
      options: RebuildOptions,
    ) => {
      const result = NuvioMediaProxy.preparePlayback({
        sessionId,
        startTimeSec: Math.max(0, timeSec),
        audioTrackIndex:
          options.audioTrackIndex ?? selectedAudioTrackRef.current,
        audioTrackCount:
          options.audioTrackCount ??
          audioTrackCountRef.current ??
          proxyAudioMetadataRef.current.length,
        generation,
      });
      if (result?.error) {
        throw new Error(result.error);
      }
      const status = await waitForPlaybackReady(sessionId, generation);
      readAudioMetadata(status.audioTracks);
      return status;
    },
    [readAudioMetadata, waitForPlaybackReady],
  );

  const nextGeneration = useCallback(
    () => sourceGenerationRef.current + ++playbackGenerationRef.current + 1000,
    [],
  );

  /** Builds a segment and immediately mounts it (seek, audio switch, retry). */
  const rebuildPlayback = useCallback(
    async (
      sessionId: string,
      localUrl: string,
      timeSec: number,
      generation: number,
      options: RebuildOptions,
    ) => {
      const sourceGeneration = sourceGenerationRef.current;
      await buildSegment(sessionId, timeSec, generation, options);
      if (
        !mountedRef.current ||
        sessionId !== proxySessionRef.current ||
        sourceGeneration !== sourceGenerationRef.current ||
        generation !== latestGenerationRef.current
      ) {
        // A newer open/seek/audio change owns the player now. Its build is the
        // only one allowed to remount the native Video.
        throw new Error(WAIT_CANCELLED);
      }
      preparedNextRef.current = null;
      nextPrepInFlightRef.current = false;
      endOfStreamRef.current = false;
      segmentEndSecRef.current = 0;
      sourceBaseTimeRef.current = Math.max(0, timeSec);
      if (options.notifySeeked) {
        pendingSeekSecRef.current = Math.max(0, timeSec);
      }
      mountPlaybackFile(localUrl);
      pushNativeLog(
        'playback_rebuilt',
        `time=${timeSec.toFixed(2)} generation=${generation} audio=${
          options.audioTrackIndex ?? selectedAudioTrackRef.current
        }`,
      );
    },
    [buildSegment, mountPlaybackFile, pushNativeLog],
  );

  /**
   * Prepares the segment that continues the current one. It is built into the
   * same cachePath, so the native rename unlinks the old inode while the old
   * player is still reading it; we only remount after the real `ended` event.
   */
  const prepareNextSegment = useCallback(
    async (startSec: number) => {
      const sessionId = proxySessionRef.current;
      if (!sessionId || nextPrepInFlightRef.current) {
        return;
      }
      const sourceGeneration = sourceGenerationRef.current;
      const localUrl = localUrlRef.current || videoUrl;
      nextPrepInFlightRef.current = true;
      const generation = nextGeneration();
      latestGenerationRef.current = generation;
      pushNativeLog(
        'next_segment_prep',
        `start=${startSec.toFixed(2)} generation=${generation}`,
      );
      const isCurrent = () =>
        mountedRef.current &&
        sourceGeneration === sourceGenerationRef.current &&
        sessionId === proxySessionRef.current &&
        generation === latestGenerationRef.current;
      try {
        await buildSegment(sessionId, startSec, generation, {});
        if (!isCurrent()) {
          return;
        }
        preparedNextRef.current = {localUrl, generation, startSec};
        pushNativeLog('next_segment_ready', `start=${startSec.toFixed(2)}`);
      } catch (err: any) {
        if (!isCurrent()) {
          return;
        }
        if (err?.message === END_OF_STREAM_ERROR) {
          preparedNextRef.current = null;
          endOfStreamRef.current = true;
          pushNativeLog('next_segment_eof', `start=${startSec.toFixed(2)}`);
        } else {
          pushNativeLog(
            'next_segment_failed',
            err?.message || String(err || 'segment build failed'),
          );
        }
      } finally {
        if (generation === latestGenerationRef.current) {
          nextPrepInFlightRef.current = false;
        }
      }
    },
    [buildSegment, nextGeneration, pushNativeLog, videoUrl],
  );

  const maybePrepareNext = useCallback(() => {
    if (
      endOfStreamRef.current ||
      preparedNextRef.current ||
      nextPrepInFlightRef.current ||
      isSwitchingRef.current
    ) {
      return;
    }
    const duration = Number(videoRef.current?.duration ?? 0);
    const current = Number(videoRef.current?.currentTime ?? 0);
    if (
      !Number.isFinite(duration) ||
      !Number.isFinite(current) ||
      duration <= 0 ||
      duration - current > PREPARE_NEXT_AHEAD_SEC
    ) {
      return;
    }
    const startSec = sourceBaseTimeRef.current + duration;
    if (startSec > 0) {
      prepareNextSegment(startSec);
    }
  }, [prepareNextSegment]);

  const applyProxySource = useCallback(
    async (
      url: string,
      headers: Record<string, string> | null,
      startTimeSec: number,
      generation: number,
    ) => {
      stopProxyPlayback(PROXY_RETIRE_DELAY_MS);
      proxyAudioMetadataRef.current = [];
      audioSignatureRef.current = '';
      preparedNextRef.current = null;
      nextPrepInFlightRef.current = false;
      endOfStreamRef.current = false;
      segmentEndSecRef.current = 0;
      const session = startProxySession(
        url,
        headers,
        startTimeSec,
        generation,
        selectedAudioTrackRef.current,
        audioTrackCountRef.current,
      );
      if (!session || generation !== sourceGenerationRef.current) {
        return;
      }
      sourceUrlRef.current = url;
      sourceHeadersRef.current = headers;
      latestGenerationRef.current = generation;
      startStatusPolling(session.sessionId, generation);
      const status = await waitForPlaybackReady(session.sessionId, generation);
      if (
        !mountedRef.current ||
        generation !== sourceGenerationRef.current ||
        generation !== latestGenerationRef.current
      ) {
        return;
      }
      readAudioMetadata(status.audioTracks);
      pushNativeLog(
        'proxy_ready',
        `url=${session.localUrl} phase=${status.phase || 'ready'}`,
      );
      sourceBaseTimeRef.current = Math.max(0, startTimeSec);
      mountPlaybackFile(session.localUrl);
    },
    [
      mountPlaybackFile,
      pushNativeLog,
      readAudioMetadata,
      startProxySession,
      startStatusPolling,
      stopProxyPlayback,
      waitForPlaybackReady,
    ],
  );

  const restartPlaybackAtRef = useRef<
    (timeSec: number, options?: RebuildOptions) => Promise<void>
  >(async () => {});

  const restartPlaybackAt = useCallback(
    async (timeSec: number, options: RebuildOptions = {}) => {
      const sessionId = proxySessionRef.current;
      if (!sessionId) {
        pushNativeLog('rebuild_skipped', 'no active local session');
        return;
      }
      const generation = nextGeneration();
      const sourceGeneration = sourceGenerationRef.current;
      latestGenerationRef.current = generation;
      preparedNextRef.current = null;
      nextPrepInFlightRef.current = false;
      endOfStreamRef.current = false;
      isSwitchingRef.current = true;
      if (!options.keepPrerollRetry) {
        prerollRetryRef.current = false;
      }
      clearPrerollWatchdog();
      try {
        await rebuildPlayback(
          sessionId,
          localUrlRef.current || videoUrl,
          timeSec,
          generation,
          options,
        );
      } catch (err: any) {
        const message = err?.message || String(err || 'local rebuild failed');
        if (
          message === WAIT_CANCELLED ||
          message === SUPERSEDED ||
          !mountedRef.current ||
          sourceGeneration !== sourceGenerationRef.current ||
          generation !== latestGenerationRef.current
        ) {
          // A newer operation owns the outcome; never emit seeked or undo its
          // audio selection.
          return;
        }
        pushNativeLog('rebuild_failed', message);
        isSwitchingRef.current = false;
        if (options.audioTrackIndex !== undefined) {
          selectedAudioTrackRef.current = options.previousAudioTrackIndex ?? -1;
          audioTrackCountRef.current = options.previousAudioTrackCount ?? 0;
          sendAudioTracks();
        }
        if (options.notifySeeked) {
          sendEventToWeb({name: 'seeked', currentTime: reportedTime()});
        }
        if (options.keepPrerollRetry) {
          // The retried file is still unplayable. Let the watchdog escalate
          // once, instead of leaving the user on a permanently black player.
          startPrerollWatchdog(localUrlRef.current || videoUrl);
        }
        // A failed seek/audio change is recoverable: the previous local file
        // remains mounted and the movie keeps playing.
      }
    },
    [
      clearPrerollWatchdog,
      nextGeneration,
      pushNativeLog,
      rebuildPlayback,
      reportedTime,
      sendAudioTracks,
      sendEventToWeb,
      startPrerollWatchdog,
      videoUrl,
    ],
  );
  restartPlaybackAtRef.current = restartPlaybackAt;

  /**
   * `ended` normally means this bounded segment finished, not that the movie
   * did. Advance to the segment prepared from the exact point where this one
   * stopped. Only a clean EOF at that point is reported as the real end.
   */
  const handleNativeEnded = useCallback(async () => {
    if (
      !mountedRef.current ||
      isSwitchingRef.current ||
      !hasPlayedOrCanPlayRef.current
    ) {
      return;
    }
    const timeSec = reportedTime();
    const durationSec = reportedDuration();
    if (durationSec > 0 && timeSec < durationSec - 1) {
      pushNativeLog(
        'ended_ignored',
        `time=${timeSec.toFixed(2)} duration=${durationSec.toFixed(2)}`,
      );
      return;
    }
    const next = preparedNextRef.current;
    if (next) {
      preparedNextRef.current = null;
      pushNativeLog(
        'segment_boundary',
        `start=${next.startSec.toFixed(2)} generation=${next.generation}`,
      );
      sourceBaseTimeRef.current = next.startSec;
      segmentEndSecRef.current = 0;
      mountPlaybackFile(next.localUrl);
      return;
    }
    if (endOfStreamRef.current) {
      pushNativeLog('ended');
      sendEventToWeb({name: 'ended'});
      return;
    }
    const sessionId = proxySessionRef.current;
    const startSec = durationSec > 0 ? durationSec : timeSec;
    if (!sessionId || startSec <= 0) {
      pushNativeLog('ended');
      sendEventToWeb({name: 'ended'});
      return;
    }
    const generation = nextGeneration();
    const sourceGeneration = sourceGenerationRef.current;
    latestGenerationRef.current = generation;
    isSwitchingRef.current = true;
    clearPrerollWatchdog();
    pushNativeLog('segment_on_demand', `start=${startSec.toFixed(2)}`);
    try {
      await rebuildPlayback(
        sessionId,
        localUrlRef.current || videoUrl,
        startSec,
        generation,
        {},
      );
    } catch (err: any) {
      const reason = err?.message || String(err || 'segment build failed');
      if (
        reason === WAIT_CANCELLED ||
        reason === SUPERSEDED ||
        !mountedRef.current ||
        sourceGeneration !== sourceGenerationRef.current ||
        generation !== latestGenerationRef.current
      ) {
        // A seek/open/close superseded this rebuild. A new source must never
        // receive the previous source's terminal `ended` event.
        return;
      }
      isSwitchingRef.current = false;
      pushNativeLog('segment_on_demand_failed', reason);
      // The mounted file has already reached EOS, so staying silent would
      // leave the UI stuck on a finished player. EOF and an unreachable
      // source both end this playback session; neither shows an error screen.
      pushNativeLog('ended');
      sendEventToWeb({name: 'ended'});
    }
  }, [
    clearPrerollWatchdog,
    mountPlaybackFile,
    nextGeneration,
    pushNativeLog,
    rebuildPlayback,
    reportedDuration,
    reportedTime,
    sendEventToWeb,
    videoUrl,
  ]);

  const handleNativeMediaError = useCallback(
    (err: any) => {
      if (!mountedRef.current) {
        return;
      }
      const mediaErr = err?.target?.error || videoRef.current?.error;
      const code =
        mediaErr?.code || (typeof err?.code === 'number' ? err.code : 4);
      const rawMessage =
        mediaErr?.message || err?.message || err?.name || 'Native player error';
      const msg = mediaErr?.code
        ? `${rawMessage} (code ${mediaErr.code})`
        : rawMessage;
      console.warn('[Vega Video onError]', msg, err, mediaErr);
      pushNativeLog('native_media_error', msg);
      captureProxyLog();

      // One decoder error is a transient reconfiguration and must never show
      // an error screen. Rebuild once from the current position; a second
      // error without a successful playback in between means the file really
      // cannot be rendered.
      if (nativeErrorCountRef.current === 0) {
        nativeErrorCountRef.current = 1;
        pushNativeLog('native_error_retry', `time=${reportedTime().toFixed(2)}`);
        restartPlaybackAtRef.current(reportedTime(), {});
        return;
      }
      forwardNativeError('native-media-error', msg, code, {
        sourceError: rawMessage,
        errorName: err?.name,
        proxyLog: proxyLogTailRef.current,
      });
    },
    [captureProxyLog, forwardNativeError, pushNativeLog, reportedTime],
  );

  const prepareSource = useCallback(async () => {
    const pending = pendingSourceRef.current;
    if (!pending) {
      return;
    }
    pendingSourceRef.current = null;
    const {url, headers, generation} = pending;
    if (generation !== sourceGenerationRef.current || !mountedRef.current) {
      return;
    }
    try {
      pushNativeLog('source_probe', 'building first bounded segment');
      await applyProxySource(url, headers, 0, generation);
    } catch (err: any) {
      const message =
        err?.message || String(err || 'local media preparation failed');
      if (
        generation !== sourceGenerationRef.current ||
        !mountedRef.current ||
        message === WAIT_CANCELLED ||
        message === SUPERSEDED ||
        message === 'Local media session was stopped'
      ) {
        // Superseded by a newer open/seek or cancelled by close: the owning
        // operation reports the outcome, never this one.
        return;
      }
      clearPrerollWatchdog();
      pushNativeLog('proxy_failed', message);
      stopProxyPlayback();
      if (message === END_OF_STREAM_ERROR) {
        // An empty result at the requested position is a normal EOF.
        sendEventToWeb({name: 'ended'});
        return;
      }
      forwardNativeError('proxy-start-failed', message, 4, {
        url,
        proxyLog: proxyLogTailRef.current,
      });
    }
  }, [
    applyProxySource,
    clearPrerollWatchdog,
    forwardNativeError,
    pushNativeLog,
    sendEventToWeb,
    stopProxyPlayback,
  ]);

  const openSource = useCallback(
    (url: string, incomingHeaders: Record<string, string> | null) => {
      clearPrerollWatchdog();
      cancelAllWaiters();
      stopProxyPlayback(PROXY_RETIRE_DELAY_MS);
      sourceGenerationRef.current += 1;
      setAutoplay(true);
      hasPlayedOrCanPlayRef.current = false;
      isSwitchingRef.current = false;
      prerollRetryRef.current = false;
      nativeErrorCountRef.current = 0;
      pendingSeekSecRef.current = null;
      proxyAudioMetadataRef.current = [];
      audioSignatureRef.current = '';
      preparedNextRef.current = null;
      nextPrepInFlightRef.current = false;
      endOfStreamRef.current = false;
      segmentEndSecRef.current = 0;
      nativeLogsRef.current = [];
      proxyLogTailRef.current = '';
      const headers =
        incomingHeaders && Object.keys(incomingHeaders).length > 0
          ? incomingHeaders
          : null;
      sourceUrlRef.current = url;
      sourceHeadersRef.current = headers;
      sourceBaseTimeRef.current = 0;
      sourceDurationSecRef.current = 0;
      setNativeVideoRect({
        x: 0,
        y: 0,
        width: WINDOW_WIDTH || 1920,
        height: WINDOW_HEIGHT || 1080,
      });
      selectedAudioTrackRef.current = -1;
      selectedTextTrackRef.current = -1;
      audioTrackCountRef.current = 0;
      pendingSourceRef.current = {
        url,
        headers,
        generation: sourceGenerationRef.current,
      };
      pushNativeLog('open', `hasHeaders=${Boolean(headers)}`);
      setPlaybackKey((prev) => prev + 1);
      setVideoUrl('');
      setSourcePendingToken((prev) => prev + 1);
    },
    [cancelAllWaiters, clearPrerollWatchdog, pushNativeLog, stopProxyPlayback],
  );

  const handleMessage = useCallback(
    (event: WebViewMessageEvent) => {
      try {
        const payload = JSON.parse(event.nativeEvent.data);
        if (payload?.type === 'NUVIO_EXIT_APP') {
          BackHandler.exitApp();
          return;
        }
        if (payload?.type === 'NUVIO_WAKE_LOCK') {
          console.info('[Vega] NUVIO_WAKE_LOCK:', payload.active);
          return;
        }
        if (payload?.type !== 'NUVIO_VEGA_PLAYER') {
          return;
        }
        const {action} = payload;
        switch (action) {
          case 'open':
            if (payload.url) {
              openSource(payload.url, payload.headers || null);
            } else {
              forwardNativeError(
                'native-open-invalid-url',
                'Playback URL is empty',
                4,
              );
            }
            break;
          case 'setHeaders':
          case 'prepare': {
            // Headers are captured once by the native session. Late updates are
            // retained for the next open; they must never restart this source.
            if (payload.headers && typeof payload.headers === 'object') {
              const merged = {
                ...(sourceHeadersRef.current || {}),
                ...payload.headers,
              };
              if (Object.keys(merged).length > 0) {
                sourceHeadersRef.current = merged;
                if (pendingSourceRef.current) {
                  pendingSourceRef.current.headers = merged;
                }
                pushNativeLog('headers', `count=${Object.keys(merged).length}`);
              }
            }
            break;
          }
          case 'play':
            setAutoplay(true);
            try {
              videoRef.current
                ?.play()
                ?.catch?.((err: any) => logControlFailure('play', err));
            } catch (err: any) {
              logControlFailure('play', err);
            }
            break;
          case 'pause':
            setAutoplay(false);
            try {
              videoRef.current?.pause();
            } catch (err: any) {
              logControlFailure('pause', err);
            }
            break;
          case 'seek': {
            if (
              typeof payload.positionMs !== 'number' ||
              !Number.isFinite(payload.positionMs) ||
              !proxySessionRef.current
            ) {
              break;
            }
            const targetSec = Math.max(0, payload.positionMs / 1000);
            pushNativeLog('seek', `time=${targetSec.toFixed(2)}`);
            restartPlaybackAt(targetSec, {notifySeeked: true});
            break;
          }
          case 'selectAudioTrack': {
            const index = Number(payload.index);
            if (
              !Number.isFinite(index) ||
              index < 0 ||
              !proxySessionRef.current
            ) {
              break;
            }
            const trackCount =
              Number.isFinite(payload.trackCount) && payload.trackCount > 0
                ? Math.floor(payload.trackCount)
                : proxyAudioMetadataRef.current.length ||
                  audioTrackCountRef.current;
            const trackIndex =
              trackCount > 0
                ? Math.min(Math.floor(index), trackCount - 1)
                : Math.floor(index);
            if (trackIndex === selectedAudioTrackRef.current) {
              break;
            }
            const previousAudioTrackIndex = selectedAudioTrackRef.current;
            const previousAudioTrackCount = audioTrackCountRef.current;
            selectedAudioTrackRef.current = trackIndex;
            audioTrackCountRef.current = trackCount;
            pushNativeLog(
              'selectAudioTrack',
              `index=${trackIndex} count=${trackCount}`,
            );
            // The rebuilt playback file has exactly one default audio track.
            // Toggling native `enabled` here races that rebuild and makes Vega
            // abort pending track reconfigurations, so the container flag is
            // the only authoritative switch.
            sendEventToWeb({
              name: 'audiotracks',
              audioTracks: extractAudioTracks(trackIndex),
            });
            restartPlaybackAt(reportedTime(), {
              audioTrackIndex: trackIndex,
              audioTrackCount: trackCount,
              previousAudioTrackIndex,
              previousAudioTrackCount,
            });
            break;
          }
          case 'selectTextTrack':
            if (
              videoRef.current?.textTracks &&
              typeof payload.index === 'number'
            ) {
              try {
                selectedTextTrackRef.current = payload.index;
                const list = videoRef.current.textTracks;
                setShowCaptions(true);
                for (let i = 0; i < list.length; i++) {
                  if (list[i]) {
                    list[i].mode = i === payload.index ? 'showing' : 'disabled';
                  }
                }
                sendEventToWeb({
                  name: 'texttracks',
                  textTracks: extractTextTracks(),
                });
              } catch (err: any) {
                logControlFailure('selectTextTrack', err);
              }
            }
            break;
          case 'setSilentSubtitle':
            try {
              const silent = Boolean(payload.silent);
              if (silent) {
                selectedTextTrackRef.current = -1;
              }
              setShowCaptions(!silent);
              const list = videoRef.current?.textTracks;
              if (list && typeof list.length === 'number') {
                for (let i = 0; i < list.length; i++) {
                  if (list[i] && silent) {
                    list[i].mode = 'disabled';
                  }
                }
              }
              sendEventToWeb({
                name: 'texttracks',
                textTracks: extractTextTracks(),
              });
            } catch (err: any) {
              logControlFailure('setSilentSubtitle', err);
            }
            break;
          case 'rate':
            if (
              typeof payload.rate === 'number' &&
              Number.isFinite(payload.rate) &&
              videoRef.current
            ) {
              try {
                videoRef.current.playbackRate = payload.rate;
              } catch (err: any) {
                logControlFailure('rate', err);
              }
            }
            break;
          case 'stop':
            clearPrerollWatchdog();
            setAutoplay(false);
            pushNativeLog('stop');
            try {
              videoRef.current?.pause();
            } catch (err: any) {
              logControlFailure('stop', err);
            }
            break;
          case 'close':
            clearPrerollWatchdog();
            cancelAllWaiters();
            stopProxyPlayback();
            sourceGenerationRef.current += 1;
            setAutoplay(true);
            hasPlayedOrCanPlayRef.current = false;
            isSwitchingRef.current = false;
            prerollRetryRef.current = false;
            pendingSeekSecRef.current = null;
            proxyAudioMetadataRef.current = [];
            audioSignatureRef.current = '';
            preparedNextRef.current = null;
            nextPrepInFlightRef.current = false;
            endOfStreamRef.current = false;
            segmentEndSecRef.current = 0;
            nativeLogsRef.current = [];
            proxyLogTailRef.current = '';
            pushNativeLog('close');
            setVideoUrl('');
            sourceUrlRef.current = '';
            sourceHeadersRef.current = null;
            sourceBaseTimeRef.current = 0;
            sourceDurationSecRef.current = 0;
            selectedTextTrackRef.current = -1;
            setNativeVideoRect({
              x: 0,
              y: 0,
              width: WINDOW_WIDTH || 1920,
              height: WINDOW_HEIGHT || 1080,
            });
            break;
          case 'displayRect': {
            const rect = payload.rect;
            if (rect && typeof rect === 'object') {
              const width = Math.max(1, Number(rect.width) || WINDOW_WIDTH || 1920);
              const height = Math.max(
                1,
                Number(rect.height) || WINDOW_HEIGHT || 1080,
              );
              setNativeVideoRect({
                x: Math.max(0, Number(rect.x) || 0),
                y: Math.max(0, Number(rect.y) || 0),
                width,
                height,
              });
            }
            break;
          }
          default:
            break;
        }
      } catch (_) {
        // Ignore non-JSON messages from web content.
      }
    },
    [
      cancelAllWaiters,
      clearPrerollWatchdog,
      extractAudioTracks,
      extractTextTracks,
      forwardNativeError,
      logControlFailure,
      openSource,
      pushNativeLog,
      reportedTime,
      restartPlaybackAt,
      sendEventToWeb,
      stopProxyPlayback,
    ],
  );

  React.useEffect(() => {
    try {
      const diagnostic = NuvioMediaProxy.proxyStatus('__diagnostic__') as {
        selfTest?: string;
      };
      console.log('[Vega][selftest]', diagnostic?.selfTest ?? 'missing');
    } catch (e) {
      console.warn('[Vega][selftest] unavailable', e);
    }
  }, []);

  React.useEffect(() => {
    if (sourcePendingToken > 0) {
      prepareSource();
    }
  }, [sourcePendingToken, prepareSource]);

  React.useEffect(() => {
    if (!webviewFailed) {
      return;
    }
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      BackHandler.exitApp();
      return true;
    });
    return () => subscription.remove();
  }, [webviewFailed]);

  React.useEffect(() => {
    return () => {
      mountedRef.current = false;
      sourceGenerationRef.current += 1;
      cancelAllWaiters();
      clearPrerollWatchdog();
      stopProxyPlayback();
      retiredProxyTimersRef.current.forEach((timer) => clearTimeout(timer));
      retiredProxyTimersRef.current = [];
    };
  }, [cancelAllWaiters, clearPrerollWatchdog, stopProxyPlayback]);

  return (
    <View style={styles.container}>
      {videoUrl ? (
        <View
          style={[
            styles.nativeVideoContainer,
            {
              left: nativeVideoRect.x,
              top: nativeVideoRect.y,
              width: nativeVideoRect.width,
              height: nativeVideoRect.height,
            },
          ]}>
          <Video
            ref={videoRef}
            key={`${playbackKey}:${videoUrl}`}
            src={videoUrl}
            autoplay={autoplay}
            preload="auto"
            width={nativeVideoRect.width}
            height={nativeVideoRect.height}
            controls={false}
            playsInline={true}
            showCaptions={showCaptions}
            scalingmode="fit"
            onComponentDidMount={() => {
              pushNativeLog(
                'mount',
                `seek=${pendingSeekSecRef.current ?? '-'}`,
              );
              if (pendingSeekSecRef.current !== null) {
                const seekTarget = pendingSeekSecRef.current;
                pendingSeekSecRef.current = null;
                sendEventToWeb({name: 'seeked', currentTime: seekTarget});
              }
              sendAudioTracks();
            }}
            onCanPlay={() => {
              hasPlayedOrCanPlayRef.current = true;
              clearPrerollWatchdog();
              nativeErrorCountRef.current = 0;
              const duration = Number(videoRef.current?.duration ?? 0);
              if (Number.isFinite(duration) && duration > 0) {
                segmentEndSecRef.current = sourceBaseTimeRef.current + duration;
              }
              pushNativeLog(
                'canplay',
                `dur=${videoRef.current?.duration ?? '-'}`,
              );
              applySelectedTextTrack();
              sendEventToWeb({
                name: 'canplay',
                duration: reportedDuration(),
                currentTime: reportedTime(),
                audioTracks: extractAudioTracks(),
                textTracks: extractTextTracks(),
              });
            }}
            onLoadedMetadata={() => {
              const duration = Number(videoRef.current?.duration ?? 0);
              if (Number.isFinite(duration) && duration > 0) {
                segmentEndSecRef.current = sourceBaseTimeRef.current + duration;
              }
              pushNativeLog(
                'loadedmetadata',
                `dur=${videoRef.current?.duration ?? '-'}`,
              );
              applySelectedTextTrack();
              sendEventToWeb({
                name: 'loadedmetadata',
                duration: reportedDuration(),
                audioTracks: extractAudioTracks(),
                textTracks: extractTextTracks(),
              });
            }}
            onPlaying={() => {
              hasPlayedOrCanPlayRef.current = true;
              clearPrerollWatchdog();
              nativeErrorCountRef.current = 0;
              pushNativeLog('playing');
              sendEventToWeb({
                name: 'playing',
                audioTracks: extractAudioTracks(),
                textTracks: extractTextTracks(),
              });
            }}
            onPause={() => {
              pushNativeLog('pause');
              sendEventToWeb({name: 'pause'});
            }}
            onWaiting={() => {
              pushNativeLog('waiting');
              sendEventToWeb({
                name: 'waiting',
                readyState: videoRef.current?.readyState ?? 0,
                networkState: videoRef.current?.networkState ?? 0,
                duration: reportedDuration(),
              });
            }}
            onStalled={() => {
              pushNativeLog('stalled');
              sendEventToWeb({
                name: 'stalled',
                readyState: videoRef.current?.readyState ?? 0,
                networkState: videoRef.current?.networkState ?? 0,
                duration: reportedDuration(),
              });
            }}
            onSeeked={() => {
              isSwitchingRef.current = false;
              sendEventToWeb({name: 'seeked', currentTime: reportedTime()});
            }}
            onTimeUpdate={() => {
              const current = Number(videoRef.current?.currentTime ?? 0);
              if (!hasPlayedOrCanPlayRef.current && current > 0.15) {
                hasPlayedOrCanPlayRef.current = true;
                clearPrerollWatchdog();
                nativeErrorCountRef.current = 0;
                pushNativeLog('playback_started', `time=${current.toFixed(2)}`);
              }
              sendEventToWeb({
                name: 'timeupdate',
                currentTime: reportedTime(),
                duration: reportedDuration(),
              });
              maybePrepareNext();
            }}
            onEnded={handleNativeEnded}
            onError={handleNativeMediaError}
          />
        </View>
      ) : null}
      <WebView
        ref={webRef}
        style={styles.webview}
        allowFileAccess
        allowSystemKeyEvents
        allowsDefaultMediaControl={true}
        domStorageEnabled
        hasTVPreferredFocus
        javaScriptEnabled
        mediaPlaybackRequiresUserAction={false}
        mixedContentMode="compatibility"
        injectedJavaScriptBeforeContentLoaded={INJECTED_PRELOAD_JS}
        source={{uri: WEBVIEW_MAIN_URL}}
        onMessage={handleMessage}
        onLoad={(_event: WebViewNavigationEvent) => {
          console.info('Page loading completed...');
          setWebviewFailed(null);
          try {
            webRef.current?.injectJavaScript(
              'try { window.__NUVIO_VEGA_DRAIN_EVENTS__ && window.__NUVIO_VEGA_DRAIN_EVENTS__(); } catch (_) {}; true;',
            );
          } catch (e) {
            console.warn('[Vega] drain events failed:', e);
          }
          hideSplashScreenCallback();
        }}
        onLoadStart={(_event: WebViewNavigationEvent) => {
          console.info('Page loading started...');
        }}
        onError={({
          nativeEvent: {code, url, description},
        }: WebViewErrorEvent) => {
          const message = description || `WebView failed to load ${url}`;
          console.error(`[onError]: (${code}: ${url}) ${message}`);
          if (!isMainWebviewDocument(url)) {
            return;
          }
          hideSplashScreenCallback();
          setWebviewFailed(message);
        }}
        onHttpError={({
          nativeEvent: {url, statusCode: code, description, isMainFrame},
        }: WebViewHttpErrorEvent) => {
          const message = description || `HTTP ${code} while loading ${url}`;
          console.error(`[onHttpError]: (${code}: ${url}) ${message}`);
          if (isMainFrame === false || !isMainWebviewDocument(url)) {
            return;
          }
          hideSplashScreenCallback();
          setWebviewFailed(message);
        }}
        onSslError={(
          {code, url, description}: SslErrorData,
          callback: {proceed: () => void; cancel: () => void},
        ) => {
          const message =
            description || `SSL error ${code} while loading ${url}`;
          console.error(`[onSslError]: (${code}: ${url}) ${message}`);
          callback?.cancel?.();
          if (!isMainWebviewDocument(url)) {
            return;
          }
          hideSplashScreenCallback();
          setWebviewFailed(message);
        }}
      />
      {webviewFailed ? (
        <View style={styles.webviewError}>
          <Text style={styles.webviewErrorTitle}>{NATIVE_TEXT.title}</Text>
          <Text style={styles.webviewErrorMessage}>{webviewFailed}</Text>
          <Pressable
            focusable
            hasTVPreferredFocus
            style={styles.webviewErrorButton}
            onPress={() => {
              setWebviewFailed(null);
              try {
                webRef.current?.reload?.();
              } catch (_) {
                // Reload may fail if the WebView is already gone; the user can
                // still exit with the button below.
              }
            }}>
            <Text style={styles.webviewErrorButtonText}>{NATIVE_TEXT.tryAgain}</Text>
          </Pressable>
          <Pressable
            focusable
            style={styles.webviewErrorButton}
            onPress={() => BackHandler.exitApp()}>
            <Text style={styles.webviewErrorButtonText}>{NATIVE_TEXT.exit}</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
};

const styles = StyleSheet.create({
  container: {flex: 1, backgroundColor: '#000000'},
  nativeVideoContainer: {
    position: 'absolute',
    backgroundColor: '#000000',
    overflow: 'hidden',
    zIndex: 0,
  },
  webview: {flex: 1, backgroundColor: 'transparent', zIndex: 1},
  webviewError: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 10,
    backgroundColor: '#000000',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 80,
    gap: 20,
  },
  webviewErrorTitle: {color: '#ffffff', fontSize: 32, fontWeight: '700'},
  webviewErrorMessage: {color: '#c7c7c7', fontSize: 18, textAlign: 'center'},
  webviewErrorButton: {
    backgroundColor: '#ffffff',
    borderRadius: 12,
    paddingHorizontal: 28,
    paddingVertical: 12,
    minWidth: 220,
    alignItems: 'center',
  },
  webviewErrorButtonText: {color: '#000000', fontSize: 18, fontWeight: '600'},
});
