// Bree voice-note STT worker for LiveKit.
//
// It joins each Bree voice room, listens to the user's microphone track, runs
// LiveKit Inference speech-to-text, and publishes the transcript on the
// `lk.transcription` text stream. The browser puts that text into the chat
// composer; the user still presses Send to send it. No LLM or TTS runs here.
//
// Run with: npm run voice-agent
// Requires LIVEKIT_URL, LIVEKIT_API_KEY and LIVEKIT_API_SECRET.

import { fileURLToPath } from "node:url";
import { Agent, AgentSession, ServerOptions, cli, defineAgent, inference } from "@livekit/agents";

const STT_MODEL = process.env.LIVEKIT_STT_MODEL?.trim() || "deepgram/flux-general";
const STT_LANGUAGE = process.env.LIVEKIT_STT_LANGUAGE?.trim() || "en";

export default defineAgent({
  entry: async (ctx) => {
    await ctx.connect();

    const session = new AgentSession({
      stt: new inference.STT({
        model: STT_MODEL,
        language: STT_LANGUAGE,
      }),
    });

    const agent = Agent.create({
      instructions: "Transcribe the user's voice note. Do not reply.",
    });

    await session.start({
      agent,
      room: ctx.room,
      inputOptions: { audioEnabled: true },
      outputOptions: {
        audioEnabled: false,
        transcriptionEnabled: true,
        syncTranscription: false,
      },
    });
  },
});

cli.runApp(
  new ServerOptions({
    agent: fileURLToPath(import.meta.url),
  }),
);
