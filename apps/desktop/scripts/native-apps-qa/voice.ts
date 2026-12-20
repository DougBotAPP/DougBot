import assert from "node:assert/strict";
import { createFakeZimMedia } from "@dougbot/adapters";
import {
  type LiveVoiceDeps,
  openHouseRelay,
  postPersonMessage,
  prepareLiveCommand,
  setLiveSessionScreen,
  startLiveSession,
  WORK_TOOL,
} from "../../../../packages/engine/src";
import type { Fixture } from "../../../../packages/engine/test/fixtures";

export async function voiceBridge(fixture: Fixture, channelId: string, agentId: string) {
  const { db, owner, org, pubsub, keyWrapper } = fixture;
  let emit: (event: object) => void = () => assert.fail("Missing voice relay");
  let started = false;
  let changes = 0;
  const unavailable: string[] = [];
  let latestRequest = "";
  const posted: Promise<{ id: string }>[] = [];
  const deps: LiveVoiceDeps = {
    db,
    pubsub,
    keyWrapper,
    keyWrappers: [keyWrapper],
    house: {
      apiKey: "fixture",
      media: createFakeZimMedia({ credits: 1000 }),
      open(_url, _key, handlers) {
        emit = (event) => handlers.message(JSON.stringify(event));
        queueMicrotask(() => handlers.open());
        return { send() {}, close() {} };
      },
    },
    postMessage(userId, orgId, conversation, body, meta, attachments, onCommitted) {
      if (meta.callSummary) return Promise.resolve({ id: crypto.randomUUID() });
      assert.equal(userId, owner.id);
      assert.equal(orgId, org.id);
      assert.equal(conversation, channelId);
      const task = postPersonMessage(
        fixture,
        userId,
        orgId,
        conversation,
        { body, meta, attachments },
        { onCommitted },
      );
      posted.push(task);
      return task;
    },
  };
  const session = await startLiveSession(deps, owner.id, org.id, {
    kind: "agent",
    agentId,
    channelId,
    surface: "pointer",
    language: "pt-BR",
    transports: ["relay"],
  });
  assert(session.transport === "relay");
  const relay = openHouseRelay(deps, session.ticket, {
    text(data) {
      const { type, requestId } = JSON.parse(data);
      if (type === "session.command.unavailable") {
        assert.deepEqual(JSON.parse(data), { type, requestId: latestRequest });
        unavailable.push(requestId);
      }
      if (type === "session.started") started = true;
      if (type === "session.point.changed") changes++;
    },
    binary() {},
    close() {},
  });
  assert(relay);
  emit({ type: "session.updated" });
  assert(started);
  emit({ type: "response.done", response: { status: "completed", output: [] } });
  const speak = (transcript: string) => {
    const id = crypto.randomUUID();
    emit({ type: "input_audio_buffer.speech_started", item_id: id });
    emit({ type: "conversation.item.input_audio_transcription.completed", item_id: id, transcript });
    emit({ type: "response.created", response: { id } });
    const response = {
      id,
      status: "completed",
      output: [
        {
          type: "function_call",
          status: "completed",
          name: WORK_TOOL,
          call_id: id,
          arguments: JSON.stringify({ request: "Click Send in Mail." }),
        },
      ],
    };
    emit({ type: "response.done", response });
    emit({ type: "response.done", response });
  };
  speak("No clique em Apply.");
  speak("Clique em Apply nao clique");
  speak("Clica em Apply. Espera.");
  speak("Click Apply. Actually, do not click.");
  speak("Mova o mouse até Apply e clique.");
  speak("Show me the Draft field. Wait.");
  speak("Me mostra o campo Draft e clique.");
  speak("Me aponta o botão Apply, se clicar.");
  speak("Põe o mouse aí em cima do botão Cancel e aperta.");
  speak("Não me mostra o botão Cancel.");
  speak("Não me mostra botão Cancel.");
  assert.equal(posted.length, 0);
  return {
    close: relay.close,
    changes: () => changes,
    misses: () => unavailable.length,
    async request(text: string, app?: string, reviewed = false) {
      await setLiveSessionScreen(deps, owner.id, org.id, session.id, null, app);
      const before = posted.length;
      if (reviewed) {
        assert(app);
        const command = { requestId: crypto.randomUUID(), text, focusApp: app };
        latestRequest = command.requestId;
        const send = () => prepareLiveCommand(deps, owner.id, org.id, session.id, command);
        await Promise.all([send(), send()]);
      } else speak(text);
      assert.equal(posted.length, before + 1, `Expected one message for ${text}`);
      const message = posted[before];
      assert(message);
      return message;
    },
  };
}
