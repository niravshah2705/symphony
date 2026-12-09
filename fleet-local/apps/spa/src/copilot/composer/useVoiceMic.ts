import { useCallback, useEffect, useRef, useState } from 'react';
import { apiUrl, authHeaders, requestCredentials } from '../../transport';

// One recording at a time, sent to the CopilotKit mount's `/transcribe` route
// (multipart `audio`, response `{text}`) — the same contract the library's own
// CopilotChat uses. The mic button only renders when `/info` advertises
// `audioFileTranscriptionEnabled`, so with no transcriptionService on the
// mount this hook is never reachable; the audio blob leaves only to our own
// BFF, never to a browser speech service.
export function useVoiceMic(
  runtimeUrl: string,
  enabled: boolean,
  onTranscript: (text: string) => void,
  onError: (message: string) => void,
): { recording: boolean; toggle: () => void } {
  const [recording, setRecording] = useState(false);
  const recorderRef = useRef<MediaRecorder | null>(null);

  useEffect(
    () => () => {
      const stream = recorderRef.current?.stream;
      recorderRef.current = null;
      stream?.getTracks().forEach((track) => track.stop());
    },
    [],
  );

  const toggle = useCallback(() => {
    const active = recorderRef.current;
    if (active) {
      active.stop();
      return;
    }
    if (!enabled || !globalThis.navigator?.mediaDevices || typeof MediaRecorder === 'undefined') {
      onError('Voice capture is not available in this browser.');
      return;
    }
    void (async () => {
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch {
        onError('Microphone permission denied.');
        return;
      }
      const recorder = new MediaRecorder(stream);
      const chunks: BlobPart[] = [];
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunks.push(event.data);
      };
      recorder.onstop = () => {
        stream.getTracks().forEach((track) => track.stop());
        recorderRef.current = null;
        setRecording(false);
        void (async () => {
          try {
            const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
            const form = new FormData();
            form.append('audio', blob, 'recording.webm');
            const response = await fetch(apiUrl(`${runtimeUrl}/transcribe`), {
              method: 'POST',
              credentials: requestCredentials(),
              // No Content-Type: the multipart boundary has to stay browser-generated, so the
              // only header this adds is the hosted deployment's Authorization.
              headers: await authHeaders(),
              body: form,
            });
            if (!response.ok) throw new Error(`transcription failed (${response.status})`);
            const data = (await response.json()) as { text?: unknown };
            if (typeof data.text === 'string' && data.text !== '') onTranscript(data.text);
          } catch (err) {
            onError(err instanceof Error ? err.message : 'Transcription failed.');
          }
        })();
      };
      recorderRef.current = recorder;
      setRecording(true);
      recorder.start();
    })();
  }, [enabled, runtimeUrl, onTranscript, onError]);

  return { recording, toggle };
}
