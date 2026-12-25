import { core, getAgentViews, getHostStates, parseAgentKey } from "@/core";
import { CHATS_NEED_UPDATE, chatsUnsupported } from "@/core/chats";
import type { ChatDeletion } from "@/core/gen";
import { Spinner, toast, toastWhile } from "@/design";
import { haptic } from "@/features/shell/haptics";
import { describeError } from "@/features/workspace/shared/errors";
import { confirmAction } from "@/features/workspace/shared/overlays";
import { type DeleteSummary, deleteSummary, folderDelete, keptFolder } from "./model";

/** A chat to delete: by its agent (live, in Done or ended), or by a folder no card uses (Cleanup). */
export type ChatTarget = { agentId: string } | { folder: string };

/** Deletes asked for and not settled yet (host + agent id or folder): a second click says so and opens no second dialog. */
const pending = new Set<string>();

/** What the confirm says about the card: its pane closes too, only the card goes, or there is no card. */
type CardFate = "pane" | "card" | null;

/** `s`: what the host's dry run found; null while it looks. */
function DeleteBody({ s, card, working }: { s: DeleteSummary | null; card: CardFate; working: boolean }) {
  const count = s ? s.kept.length + s.more : 0;
  return (
    <div className="flex flex-col gap-2.5">
      {card && (
        <p>
          {card === "pane" ? "Its pane closes and its card leaves the board." : "Its card leaves the board."}
          {working && <span className="mt-1 block font-semibold text-warn">It is working: deleting stops it.</span>}
        </p>
      )}
      {!s ? (
        <p className="flex items-start gap-2" role="status">
          <Spinner size={14} label="Looking into its folder" className="mt-1" />
          <span>Its folder is removed too, unless it holds something you or the agent made. Looking into it…</span>
        </p>
      ) : s.folderGoes ? (
        <p>
          Its folder <span className="font-mono break-all">{s.folder}</span> is removed: nothing but omp's own files is in it.
        </p>
      ) : s.sharedWith ? (
        <p>
          Its folder <span className="font-mono break-all">{s.folder}</span> stays: “{s.sharedWith}” works in it too.
        </p>
      ) : (
        <div className="flex flex-col gap-1.5">
          <p>
            Its folder <span className="font-mono break-all">{s.folder}</span> stays: it holds {count === 1 ? "something" : `${count} things`} you or the agent made.
          </p>
          <ul aria-label="Kept in the folder" className="max-h-40 overflow-auto rounded-md well px-2.5 py-1.5 font-mono text-2xs leading-relaxed text-ink-2">
            {s.kept.map((name) => (
              <li key={name} className="truncate" title={name}>
                {name}
              </li>
            ))}
            {s.more > 0 && <li className="font-sans text-mute">and {s.more} more</li>}
          </ul>
        </div>
      )}
      <p className="text-xs text-mute">The conversation stays in omp's history: Past sessions can still open it.</p>
    </div>
  );
}

/** Why nothing was deleted: the open confirm says it, or a toast once that was answered. */
interface Refusal {
  title: string;
  description: string;
  status: "error" | "idle";
}

function failed(title: string, e: unknown): Refusal {
  if (chatsUnsupported(e)) return { title: CHATS_NEED_UPDATE.title, description: CHATS_NEED_UPDATE.hint, status: "error" };
  const d = describeError(e);
  return { title, description: d.hint ? `${d.title} — ${d.hint}` : d.title, status: "error" };
}

/**
 * Delete a chat: a confirm that says what goes and what stays (the pane, the card, the folder or what keeps it, the
 * conversation in Past sessions), then the delete and a toast. The confirm opens at once with what the app knows, and
 * the host's dry run (`chat.delete`) fills in the folder; confirmed before that, the delete goes on once it is in.
 * A folder without a card that holds files someone made has nothing to delete; nor has one an agent works in again
 * (its chat resumed after the list was read), which a folder's confirm can't warn of: the confirm says so instead.
 * Resolves to what the host did; null when cancelled, refused or failed (failures toast). Never rejects.
 */
export async function deleteChat(hostId: string, target: ChatTarget, name?: string): Promise<ChatDeletion | null> {
  const id = `${hostId}\u0000${"agentId" in target ? target.agentId : target.folder}`;
  const label = name ? `“${name}”` : "this chat";
  if (pending.has(id)) {
    toast({ title: `Already deleting ${label}`, status: "running", duration: 2500 });
    return null;
  }
  pending.add(id);
  const host = core.host(hostId);
  const home = getHostStates()[hostId]?.info.home;
  const agent = "agentId" in target ? getAgentViews().find((a) => a.hostId === hostId && a.id === target.agentId) : undefined;
  const card: CardFate = "agentId" in target ? (agent && !agent.parked ? "pane" : "card") : null;
  const body = (s: DeleteSummary | null) => <DeleteBody s={s} card={card} working={s ? s.working : agent?.column === "running"} />;

  const look = async (): Promise<{ s: DeleteSummary; no?: undefined } | { no: Refusal }> => {
    try {
      const s = deleteSummary(await host.call("chat.delete", { ...target, dryRun: true }), home);
      const does = "agentId" in target ? "confirm" : folderDelete(s);
      if (does === "inUse")
        return { no: { title: `Not deleted: ${label} is working`, description: "Its chat was resumed after this list was read. Delete it again: the confirm then says that deleting stops it.", status: "idle" } };
      if (does === "nothing") return { no: { title: "Nothing to delete", description: `${s.folder} holds files you or the agent made; TeleFlock leaves it alone.`, status: "idle" } };
      return { s };
    } catch (e) {
      return { no: failed(`Couldn't delete ${label}`, e) };
    }
  };
  const found = look();

  const remove = async (): Promise<ChatDeletion | null> => {
    let no = (await found).no;
    if (!no) {
      try {
        const done = await host.call("chat.delete", target);
        haptic("success");
        const kept = keptFolder(done, home);
        toast({ title: "Chat deleted", description: kept ? `Folder kept: ${kept}` : undefined, duration: kept ? 8000 : 3000 });
        return done;
      } catch (e) {
        no = failed(`Couldn't delete ${label}`, e);
      }
    }
    haptic("warning");
    toast(no);
    return null;
  };

  try {
    const ok = await confirmAction(
      { title: `Delete chat ${label}?`, body: body(null), confirmLabel: "Delete chat", danger: true },
      found.then((f) => (f.no ? { title: f.no.title, body: f.no.description, confirmLabel: null, danger: false } : { body: body(f.s) })),
    );
    return ok ? await toastWhile(`Deleting chat ${label}…`, remove()) : null;
  } finally {
    pending.delete(id);
  }
}

/** "Delete chat…" for an agent on the board (card menus, the session's actions menu). */
export function deleteChatAgent(key: string): Promise<ChatDeletion | null> {
  const { hostId, agentId } = parseAgentKey(key);
  const agent = getAgentViews().find((a) => a.key === key);
  return deleteChat(hostId, { agentId }, agent ? agent.title || agent.name : undefined);
}
