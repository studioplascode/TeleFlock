import { expect, test } from "bun:test";
import { sendOnce } from "./sendOnce";

test("a second send while the first is on its way does nothing but say so; after it, and after a failure, sending works again", async () => {
  const running = { current: false };
  const sent: string[] = [];
  let busy = 0;
  let deliver = () => {};
  const send = sendOnce(
    running,
    (text: string) =>
      new Promise<void>((resolve) => {
        sent.push(text);
        deliver = resolve;
      }),
    () => busy++,
  );
  const first = send("fix it");
  // Enter again during the round trip: a new render's `send` shares the same box.
  await sendOnce(running, async (_text: string) => void sent.push("again"), () => busy++)("fix it");
  expect(sent).toEqual(["fix it"]);
  expect(busy).toBe(1);
  deliver();
  await first;
  const failing = sendOnce(running, () => Promise.reject(new Error("offline")), () => busy++);
  await expect(failing()).rejects.toThrow("offline");
  void send("next");
  expect(sent).toEqual(["fix it", "next"]);
});
