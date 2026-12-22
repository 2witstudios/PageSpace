import type { ReactNode } from "react";
import {
  ArrowRight,
  AtSign,
  BatteryFull,
  Bell,
  Bold,
  Bot,
  Calendar,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Code,
  Ellipsis,
  File,
  FileCode,
  FileImage,
  FilePenLine,
  FileSpreadsheet,
  FileText,
  FilePlus,
  Files,
  Folder,
  Hash,
  History,
  Italic,
  List,
  ListOrdered,
  ListTodo,
  MessagesSquare,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  Paperclip,
  Phone,
  Plus,
  Quote,
  Search,
  Settings,
  Share2,
  Signal,
  SquarePen,
  SquareTerminal,
  Strikethrough,
  Wifi,
  X,
  type LucideIcon,
} from "lucide-react";
import "./imago-window.css";

/**
 * Imago drawn for the marketing site: one rail, the open page, and one chat bound
 * to it. A picture, not an app: nothing in it is interactive, it has no headings
 * (so the page outline stays the page's own), and to assistive tech it is a
 * single labelled image. See imago-window.css for where it comes from.
 */

export type ImagoPageType = "doc" | "tasks" | "sheet" | "channel" | "folder" | "agent" | "canvas" | "code" | "file";

/** Page-type icons as apps/imago's page-type-icon.ts draws them. */
const PAGE_ICONS: Record<ImagoPageType, LucideIcon> = {
  doc: FileText,
  tasks: ListTodo,
  sheet: FileSpreadsheet,
  channel: Hash,
  folder: Folder,
  agent: Bot,
  canvas: FileImage,
  code: FileCode,
  file: File,
};

export function ImagoPageIcon({ type, size = 14 }: { type: ImagoPageType; size?: number }) {
  const Icon = PAGE_ICONS[type];
  return <Icon size={size} style={{ color: `var(--imw-type-${type})` }} />;
}

/** Imago's orb, the assistant's face. */
export function ImagoOrb({ size }: { size: number }) {
  return <span className="imw-orb" style={{ width: size, height: size }} />;
}

function Control({ icon: Icon, size = 15, className = "", off = false }: { icon: LucideIcon; size?: number; className?: string; off?: boolean }) {
  return (
    <span className={`imw-control ${className}`} data-off={off || undefined}>
      <Icon size={size} />
    </span>
  );
}

function Frame({ label, className = "", children }: { label: string; className?: string; children: ReactNode }) {
  return (
    <div className={`imw ${className}`} role="img" aria-label={label}>
      <div className="imw-frame">{children}</div>
    </div>
  );
}

// ─── Rail ────────────────────────────────────────────────────────────────────

function Tile({ icon: Icon, large = false, active = false, count }: { icon: LucideIcon; large?: boolean; active?: boolean; count?: ReactNode }) {
  return (
    <span className={`imw-tile${large ? " imw-tile-lg" : ""}`} data-active={active || undefined}>
      <Icon size={large ? 19 : 17} />
      {count}
    </span>
  );
}

function Rail({ drive, user, unread, tasksCount }: { drive: string; user: string; unread?: number; tasksCount?: number }) {
  return (
    <div className="imw-rail">
      <span className="imw-drive">{drive}</span>
      <Tile icon={Search} />
      <span className="imw-tile imw-tile-lg"><ImagoOrb size={23} /></span>
      <Tile icon={Files} large active />
      <Tile icon={MessagesSquare} large count={unread ? <span className="imw-count">{unread}</span> : null} />
      <Tile icon={ListTodo} large count={tasksCount ? <span className="imw-count" data-demo-part="tasks-count">{tasksCount}</span> : null} />
      <span className="imw-rule" />
      <Tile icon={Calendar} />
      <Tile icon={SquareTerminal} />
      <span className="imw-grow" />
      <Tile icon={Ellipsis} />
      <Tile icon={Bell} />
      <Tile icon={Settings} />
      <span className="imw-avatar">{user}</span>
    </div>
  );
}

// ─── Tabs and the Pages list ─────────────────────────────────────────────────

export interface ImagoTab {
  type: ImagoPageType;
  title: string;
  active?: boolean;
}

function TabBar({ tabs }: { tabs: ImagoTab[] }) {
  return (
    <div className="imw-tabs">
      <Control icon={ChevronLeft} />
      <Control icon={ChevronRight} off />
      {tabs.map((tab, i) => (
        <span className={`imw-tab${i > 1 && !tab.active ? " imw-tab-extra" : ""}`} data-active={tab.active || undefined} key={tab.title}>
          <ImagoPageIcon type={tab.type} />
          <span className="imw-truncate">{tab.title}</span>
          {tab.active ? <X size={11} /> : null}
        </span>
      ))}
      <Control icon={Plus} size={14} />
    </div>
  );
}

export interface ImagoTreeRow {
  type: ImagoPageType;
  title: string;
  depth?: number;
  active?: boolean;
  /** A folder's disclosure: open, closed, or none for a page without children. */
  open?: boolean;
}

function ImagoTreeRows({ rows }: { rows: ImagoTreeRow[] }) {
  return rows.map((row) => (
    <span className="imw-row" data-active={row.active || undefined} key={row.title} style={{ paddingLeft: 14 + (row.depth ?? 0) * 16 }}>
      {row.open === undefined ? null : (
        <ChevronRight className="imw-chevron" size={12} style={{ transform: row.open ? "rotate(90deg)" : undefined }} />
      )}
      <ImagoPageIcon type={row.type} size={15} />
      <span className="imw-truncate">{row.title}</span>
    </span>
  ));
}

/** The Pages list: its head, its filter, and the tree. */
export function ImagoPagesList({ rows }: { rows: ImagoTreeRow[] }) {
  return (
    <>
      <div className="imw-head">
        <span className="imw-grow">Pages</span>
        <Control icon={Plus} />
        <Control icon={PanelLeftClose} />
      </div>
      <div className="imw-pane-body">
        <span className="imw-filter"><Search size={14} />Search pages</span>
        <span className="imw-group">Pages</span>
        <ImagoTreeRows rows={rows} />
      </div>
    </>
  );
}

// ─── The open page ───────────────────────────────────────────────────────────

export interface ImagoFace {
  initials: string;
  color: string;
}

/** The page head: where the page sits, who is on it, Share, its menu, and close. */
export function ImagoPageHead({ path, faces = [], leading, actions }: { path: string[]; faces?: ImagoFace[]; leading?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="imw-head">
      {leading}
      {path.slice(0, -1).map((crumb) => (
        <span className="imw-crumb" key={crumb}>{crumb} ›</span>
      ))}
      <span className="imw-crumb-here imw-truncate">{path[path.length - 1]}</span>
      <span className="imw-grow" />
      {faces.length > 0 ? (
        <span className="imw-faces">
          {faces.map((f) => (
            <span className="imw-avatar" key={f.initials} style={{ background: f.color }}>{f.initials}</span>
          ))}
        </span>
      ) : null}
      {actions}
      <span className="imw-share"><Share2 size={13} />Share</span>
      <Control icon={Ellipsis} />
      <span className="imw-head-rule" />
      <Control icon={X} size={13} />
    </div>
  );
}

/** The flat formatting strip under a document's head. */
export function ImagoDocTools() {
  return (
    <div className="imw-tools">
      <span className="imw-tool-select">Paragraph<ChevronDown size={12} /></span>
      <span className="imw-tool-rule" />
      {[Bold, Italic, Strikethrough, Code].map((Icon, i) => (
        <span className="imw-tool" key={i}><Icon size={15} /></span>
      ))}
      <span className="imw-tool-rule" />
      {[List, ListOrdered, Quote].map((Icon, i) => (
        <span className="imw-tool" key={i}><Icon size={15} /></span>
      ))}
    </div>
  );
}

// ─── The chat ────────────────────────────────────────────────────────────────

const CALL_ICONS = {
  "Read Page": FileText,
  "Edit Document": FilePenLine,
  "Create Page": FilePlus,
  "Create Task": ListTodo,
  "Update Task": ListTodo,
  "Edit Sheet": FileSpreadsheet,
} satisfies Record<string, LucideIcon>;

export interface ImagoToolCall {
  tool: keyof typeof CALL_ICONS;
  target: string;
}

export interface ImagoTurn {
  said: string;
  calls?: ImagoToolCall[];
  reply: ReactNode;
}

function Turn({ turn, live }: { turn: ImagoTurn; live: boolean }) {
  const part = (name: string) => (live ? { "data-demo-part": name } : {});
  return (
    <>
      <span className="imw-said" {...part("prompt")}>{turn.said}</span>
      {turn.calls ? (
        <div className="imw-run">
          {turn.calls.map((call) => {
            const Icon = CALL_ICONS[call.tool];
            return (
              <span className="imw-call" key={`${call.tool} ${call.target}`} {...part("tool")}>
                <ChevronRight size={11} />
                <Icon size={13} />
                <span className="imw-truncate">{call.tool}: {call.target}</span>
                <Check className="imw-check" size={13} {...part("check")} />
              </span>
            );
          })}
        </div>
      ) : null}
      <div {...part("reply")}>{turn.reply}</div>
    </>
  );
}

function Chat({ turns, placeholder, live = false }: { turns: ImagoTurn[]; placeholder: string; live?: boolean }) {
  return (
    <div className="imw-chat">
      <div className="imw-head">
        <Control icon={ChevronLeft} className="imw-back" size={20} />
        <span className="imw-picker"><ImagoOrb size={20} />Imago<ChevronDown size={12} /></span>
        <span className="imw-grow" />
        <Control icon={History} />
        <Control icon={SquarePen} />
        <Control icon={PanelRightClose} className="imw-collapse" />
      </div>
      <ImagoConversation turns={turns} placeholder={placeholder} live={live} />
    </div>
  );
}

/** A thread and its composer, resting at the newest message. */
export function ImagoConversation({ turns, placeholder, live = false }: { turns: ImagoTurn[]; placeholder: string; live?: boolean }) {
  return (
    <>
      <div className="imw-thread">
        {turns.map((turn, i) => (
          <Turn turn={turn} live={live && i === turns.length - 1} key={turn.said} />
        ))}
      </div>
      <div className="imw-composer">
        <span>{placeholder}</span>
        <span className="imw-composer-row">
          <Control icon={Paperclip} />
          <Control icon={AtSign} />
          <Control icon={Phone} />
          <span className="imw-grow" />
          <span className="imw-send"><ArrowRight size={15} /></span>
        </span>
      </div>
    </>
  );
}

/** Imago's chat without the rest of the window. */
export function ImagoChat({ label, turns, placeholder }: { label: string; turns: ImagoTurn[]; placeholder: string }) {
  return (
    <Frame label={label} className="imw-chat-only">
      <Chat turns={turns} placeholder={placeholder} />
    </Frame>
  );
}

/** Imago on a phone, one screen at a time: the chat, under the status bar. */
export function ImagoPhone({ label, turns, placeholder }: { label: string; turns: ImagoTurn[]; placeholder: string }) {
  return (
    <Frame label={label} className="imw-phone">
      <div className="imw-status">
        <span>9:41</span>
        <span className="imw-grow" />
        <Signal size={13} />
        <Wifi size={13} />
        <BatteryFull size={16} />
      </div>
      <Chat turns={turns} placeholder={placeholder} />
    </Frame>
  );
}

export interface ImagoWindowProps {
  /** What the picture shows, for people who cannot see it. */
  label: string;
  drive: string;
  user: string;
  unread?: number;
  tasksCount?: number;
  tabs: ImagoTab[];
  /** The page tree, shown where the window is wide enough to dock it. */
  tree?: ImagoTreeRow[];
  path: string[];
  faces?: ImagoFace[];
  /** The open document's blocks. */
  children: ReactNode;
  turns: ImagoTurn[];
  placeholder: string;
  /** Marks the last turn for HeroDemo to play. */
  live?: boolean;
  className?: string;
}

export function ImagoWindow({ label, drive, user, unread, tasksCount, tabs, tree, path, faces, children, turns, placeholder, live, className }: ImagoWindowProps) {
  return (
    <Frame label={label} className={className}>
      <Rail drive={drive} user={user} unread={unread} tasksCount={tasksCount} />
      <div className="imw-stage">
        <TabBar tabs={tabs} />
        <div className="imw-columns">
          {tree ? <div className="imw-pane"><ImagoPagesList rows={tree} /></div> : null}
          <div className="imw-page">
            <ImagoPageHead path={path} faces={faces} leading={tree ? null : <Control icon={PanelLeftOpen} />} />
            <ImagoDocTools />
            <div className="imw-doc">{children}</div>
          </div>
          <Chat turns={turns} placeholder={placeholder} live={live} />
        </div>
      </div>
    </Frame>
  );
}
