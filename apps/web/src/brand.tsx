// Chat app logos. Brand marks come from Simple Icons (CC0); apps without one there use a plain line icon.
// The marks only name the app a payment came through, next to its label.
import { BadgeCheck, Globe, Hash, Link2, MessageSquareText } from "lucide-react";
import { useEffect, useState } from "react";
import {
  siDiscord,
  siGooglechat,
  siGooglemessages,
  siImessage,
  siInstagram,
  siLine,
  siMessenger,
  siReddit,
  siTelegram,
  siViber,
  siWechat,
  siWhatsapp,
  siX,
} from "simple-icons";
import { api, CHANNEL_COLOR, CHANNEL_LABEL, type Channel } from "./lib.ts";

const MARKS: Partial<Record<Channel, string>> = {
  TELEGRAM: siTelegram.path,
  WHATSAPP: siWhatsapp.path,
  DISCORD: siDiscord.path,
  MESSENGER: siMessenger.path,
  INSTAGRAM: siInstagram.path,
  REDDIT: siReddit.path,
  X: siX.path,
  IMESSAGE: siImessage.path,
  GOOGLE_CHAT: siGooglechat.path,
  LINE: siLine.path,
  VIBER: siViber.path,
  WECHAT: siWechat.path,
  RCS: siGooglemessages.path,
};

/** The app's logo in its own colour, or in the text colour when `mono` (for use on a coloured button). */
export function AppLogo({ channel, size = 18, mono = false }: { channel: Channel; size?: number; mono?: boolean }) {
  const color = mono ? "currentColor" : CHANNEL_COLOR[channel];
  const label = CHANNEL_LABEL[channel] ?? channel;
  const d = MARKS[channel];
  if (d)
    return (
      <svg viewBox="0 0 24 24" width={size} height={size} role="img" aria-label={label} style={{ fill: color }}>
        <path d={d} />
      </svg>
    );
  const Icon = channel === "WEB" ? Globe : channel === "SLACK" ? Hash : channel === "CHAIN" ? Link2 : MessageSquareText;
  return <Icon size={size} color={color} aria-label={label} />;
}

/**
 * DR-0030: the official Passround accounts, so people can tell the real bots from look-alikes. The server builds every
 * link from its own configuration and lists only the chat apps it runs; nothing shows until that list loads.
 */
export type OfficialChannel = { channel: Channel; url: string; handle?: string };

/** The official accounts from the server (https links only); empty until loaded or when none are configured. */
export function useOfficialChannels(): { list: OfficialChannel[]; loaded: boolean } {
  const [state, setState] = useState<{ list: OfficialChannel[]; loaded: boolean }>({ list: [], loaded: false });
  useEffect(() => {
    void api<{ channels: OfficialChannel[] }>("GET", "/v1/public/channels").then(
      (r) => setState({ list: r.channels.filter((c) => c.url.startsWith("https://")), loaded: true }),
      () => setState({ list: [], loaded: true }),
    );
  }, []);
  return state;
}

export function OfficialLinks({ title = "Official Passround" }: { title?: string }) {
  const { list } = useOfficialChannels();
  if (!list.length) return null;
  return (
    <nav className="official" aria-label={title}>
      <span className="official-title">
        <BadgeCheck size={15} aria-hidden="true" /> {title}
      </span>
      <div className="official-links">
        {list.map((c) => (
          <a
            key={c.channel}
            href={c.url}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`Passround on ${CHANNEL_LABEL[c.channel] ?? c.channel}${c.handle ? `: ${c.handle}` : ""}`}
          >
            <AppLogo channel={c.channel} size={18} />
            <span className="official-name">
              <span>{CHANNEL_LABEL[c.channel] ?? c.channel}</span>
              {c.handle && <span className="official-handle">{c.handle}</span>}
            </span>
          </a>
        ))}
      </div>
    </nav>
  );
}
