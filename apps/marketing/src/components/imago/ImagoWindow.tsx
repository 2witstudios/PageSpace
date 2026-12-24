import { Fragment, type ReactNode } from "react";
import {
  ArrowRight,
  AtSign,
  AudioLines,
  BatteryFull,
  Bell,
  Bold,
  Bot,
  Calendar,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleCheckBig,
  Code,
  Ellipsis,
  Eye,
  File,
  FileCode,
  FileImage,
  FileSpreadsheet,
  FileText,
  Files,
  Folder,
  Hash,
  History,
  House,
  Italic,
  Link,
  List,
  ListOrdered,
  ListTodo,
  MessagesSquare,
  Mic,
  PanelLeft,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  Plus,
  Quote,
  Search,
  Settings,
  Share2,
  Signal,
  SquarePen,
  SquareTerminal,
  Strikethrough,
  Table,
  Wifi,
  Wrench,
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

/** Page-type icons as Imago's page-type-icon.ts draws them. */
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

/** Imago's orb, the assistant's face: the app's own engine, captured by scripts/capture-orb.spec.ts. */
function ImagoOrb() {
  return <span className="imw-orb" />;
}

function Control({ icon: Icon, size = 15, className = "", off = false }: { icon: LucideIcon; size?: number; className?: string; off?: boolean }) {
  return (
    <span className={`imw-control ${className}`} data-off={off || undefined}>
      <Icon size={size} />
    </span>
  );
}

function DriveMenu({ drive }: { drive: string }) {
  return <span className="imw-drive-menu"><span className="imw-truncate">{drive}</span><ChevronDown size={12} /></span>;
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
      <Icon size={large ? 20 : 18} />
      {count}
    </span>
  );
}

/** The rail, in the order of ui/frame/rail: the drive, Search, the four sections, the tools, and the foot. */
function Rail({ drive, user, unread, tasksCount }: { drive: string; user: string; unread?: number; tasksCount?: number }) {
  return (
    <div className="imw-rail">
      <span className="imw-drive">{drive[0]}</span>
      <Tile icon={Search} />
      <div className="imw-tiles">
        <Tile icon={House} large />
        <Tile icon={Files} large active />
        <Tile icon={MessagesSquare} large count={unread ? <span className="imw-count">{unread}</span> : null} />
        <Tile icon={ListTodo} large count={tasksCount ? <span className="imw-count" data-demo-part="tasks-count">{tasksCount}</span> : null} />
      </div>
      <span className="imw-rule" />
      <div className="imw-tiles">
        <Tile icon={Calendar} />
        <Tile icon={SquareTerminal} />
      </div>
      <span className="imw-grow" />
      <div className="imw-tiles">
        <Tile icon={Ellipsis} />
        <Tile icon={Bell} />
        <Tile icon={Settings} />
        <span className="imw-avatar">{user}</span>
      </div>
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
      {tabs.map((tab) => (
        <span className="imw-tab" data-active={tab.active || undefined} key={tab.title}>
          <ImagoPageIcon type={tab.type} />
          <span className="imw-tab-title imw-truncate">{tab.title}</span>
          <span className="imw-tab-close"><X size={10} /></span>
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
    <span className="imw-row" data-active={row.active || undefined} key={row.title} style={{ paddingLeft: 6 + (row.depth ?? 0) * 16 }}>
      <span className="imw-chevron">
        {row.open === undefined ? null : <ChevronRight size={12} style={{ transform: row.open ? "rotate(90deg)" : undefined }} />}
      </span>
      <ImagoPageIcon type={row.type} size={16} />
      <span className="imw-truncate">{row.title}</span>
    </span>
  ));
}

/** The Pages list: its head, with the drive it shows, its filter, and the tree. */
export function ImagoPagesList({ drive, rows }: { drive: string; rows: ImagoTreeRow[] }) {
  return (
    <>
      <div className="imw-head">
        <span className="imw-list-title">Pages</span>
        <DriveMenu drive={drive} />
        <span className="imw-grow" />
        <Control icon={Plus} size={16} />
        <Control icon={PanelLeftClose} size={16} />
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

/** The page head: where the page sits, Share, its menu, and close. */
export function ImagoPageHead({ path, leading, actions }: { path: string[]; leading?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="imw-head">
      {leading}
      {path.slice(0, -1).map((crumb) => (
        <Fragment key={crumb}>
          <span className="imw-crumb imw-truncate">{crumb}</span>
          <span className="imw-crumb">›</span>
        </Fragment>
      ))}
      <span className="imw-crumb-here imw-truncate">{path[path.length - 1]}</span>
      <span className="imw-grow" />
      {actions}
      <span className="imw-share"><Share2 size={16} />Share</span>
      <Control icon={Ellipsis} />
      <span className="imw-head-rule" />
      <Control icon={X} size={12} />
    </div>
  );
}

/** The flat formatting strip under a document's head. */
export function ImagoDocTools() {
  const tools = (icons: LucideIcon[]) => icons.map((Icon, i) => <span className="imw-tool" key={i}><Icon size={16} /></span>);
  return (
    <div className="imw-tools">
      <span className="imw-tool-select">Paragraph<ChevronDown size={16} /></span>
      <span className="imw-tool-rule" />
      {tools([Bold, Italic, Strikethrough, Code, Link])}
      <span className="imw-tool-rule" />
      {tools([List, ListOrdered, Quote])}
      <span className="imw-tool-extra">
        <span className="imw-tool-rule" />
        {tools([Table])}
      </span>
      <span className="imw-tool-fonts">
        <span className="imw-tool-rule" />
        <span className="imw-tool-select">Default<ChevronDown size={16} /></span>
        <span className="imw-tool-select">Default<ChevronDown size={16} /></span>
      </span>
      <span className="imw-saved">Saved</span>
    </div>
  );
}

// ─── The chat ────────────────────────────────────────────────────────────────

/**
 * How the app words each call (CompactToolCallRenderer, TaskRenderer): its icon,
 * its title, and the result after the check. Reads and creates fold into one
 * "Ran N commands" row when they run back to back; edits and tasks never do.
 */
const CALLS = {
  read: { icon: Eye, folds: "Read", title: (page: string) => `Read: "${page}"`, result: (page: string) => page },
  create: { icon: Plus, folds: "Create", title: (page: string) => `Create: "${page}"`, result: () => "Successfully created" },
  replace: { icon: SquarePen, folds: null, title: (page: string) => `Replace: "${page}"`, result: () => "Successfully replaced" },
  createTask: { icon: ListTodo, folds: null, title: (task: string) => `Created task: "${task}"`, result: () => "Done" },
  updateTask: { icon: ListTodo, folds: null, title: (task: string) => `Updated task: "${task}"`, result: () => "Done" },
} satisfies Record<string, { icon: LucideIcon; folds: string | null; title: (target: string) => string; result: (target: string) => string }>;

export interface ImagoToolCall {
  tool: keyof typeof CALLS;
  target: string;
}

export interface ImagoTurn {
  said: string;
  calls?: ImagoToolCall[];
  reply: ReactNode;
}

interface CallRow {
  title: string;
  icon?: LucideIcon;
  result?: string;
  /** An edit's row: a step larger and quieter than the rest, as the app sets it. */
  edit?: boolean;
}

/** The rows a turn's calls take, with back-to-back reads and creates folded into one. */
export function callRows(calls: ImagoToolCall[]): CallRow[] {
  const rows: CallRow[] = [];
  let run: ImagoToolCall[] = [];
  const flush = () => {
    if (run.length > 1) {
      const counts = new Map<string, number>();
      for (const { tool } of run) counts.set(CALLS[tool].folds ?? tool, (counts.get(CALLS[tool].folds ?? tool) ?? 0) + 1);
      rows.push({ title: `Ran ${run.length} commands (${[...counts].map(([name, n]) => `${name} ×${n}`).join(", ")})` });
    } else if (run.length === 1) rows.push(row(run[0]));
    run = [];
  };
  const row = ({ tool, target }: ImagoToolCall): CallRow => ({
    title: CALLS[tool].title(target),
    icon: CALLS[tool].icon,
    result: CALLS[tool].result(target),
    edit: tool === "replace",
  });
  for (const call of calls) {
    if (CALLS[call.tool].folds !== null) run.push(call);
    else {
      flush();
      rows.push(row(call));
    }
  }
  flush();
  return rows;
}

function Turn({ turn, live }: { turn: ImagoTurn; live: boolean }) {
  const part = (name: string) => (live ? { "data-demo-part": name } : {});
  return (
    <>
      <span className="imw-said" {...part("prompt")}>{turn.said}</span>
      {turn.calls ? (
        <div className="imw-run">
          {callRows(turn.calls).map(({ title, icon: Icon, result, edit }) => (
            <span className="imw-call" data-edit={edit || undefined} key={title} {...part("tool")}>
              <ChevronRight size={12} />
              {Icon ? <Icon size={12} /> : null}
              <span className="imw-call-title imw-truncate">{title}</span>
              <CircleCheckBig className="imw-check" size={12} {...part("check")} />
              {result ? <span className="imw-call-result imw-truncate">{result}</span> : null}
            </span>
          ))}
        </div>
      ) : null}
      <div {...part("reply")}>{turn.reply}</div>
    </>
  );
}

function Chat({ drive, turns, placeholder, live = false }: { drive?: string; turns: ImagoTurn[]; placeholder: string; live?: boolean }) {
  return (
    <div className="imw-chat">
      <div className="imw-head">
        <Control icon={PanelLeft} className="imw-sidebar" size={20} />
        {drive ? <DriveMenu drive={drive} /> : null}
        <span className="imw-picker"><ImagoOrb />Imago<ChevronDown size={12} /></span>
        <span className="imw-grow" />
        <Control icon={History} />
        <Control icon={SquarePen} />
        <Control icon={Ellipsis} />
        <Control icon={PanelRightClose} className="imw-collapse" size={16} />
      </div>
      <ImagoConversation turns={turns} placeholder={placeholder} live={live} />
    </div>
  );
}

/** A thread and its composer: read from the top, or resting at the newest message once it is full. */
export function ImagoConversation({ turns, placeholder, live = false }: { turns: ImagoTurn[]; placeholder: string; live?: boolean }) {
  return (
    <>
      <div className="imw-thread">
        <div className="imw-turns">
          {turns.map((turn, i) => (
            <Turn turn={turn} live={live && i === turns.length - 1} key={turn.said} />
          ))}
        </div>
      </div>
      <div className="imw-composer">
        <span className="imw-placeholder">{placeholder}</span>
        <span className="imw-composer-row">
          <Control icon={AtSign} size={16} />
          <Control icon={AudioLines} size={16} />
          <Control icon={Wrench} size={16} off />
          <span className="imw-grow" />
          <Control icon={Mic} size={16} className="imw-mic" />
          <span className="imw-send"><ArrowRight size={16} /></span>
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
export function ImagoPhone({ label, drive, turns, placeholder }: { label: string; drive: string; turns: ImagoTurn[]; placeholder: string }) {
  return (
    <Frame label={label} className="imw-phone">
      <div className="imw-status">
        <span>9:41</span>
        <span className="imw-grow" />
        <Signal size={18} />
        <Wifi size={18} />
        <BatteryFull size={24} />
      </div>
      <Chat drive={drive} turns={turns} placeholder={placeholder} />
    </Frame>
  );
}

export interface ImagoWindowProps {
  /** What the picture shows, for people who cannot see it. */
  label: string;
  /** The drive's name; the rail shows its initial. */
  drive: string;
  user: string;
  unread?: number;
  tasksCount?: number;
  tabs: ImagoTab[];
  /** The page tree, shown where the window is wide enough to dock it. */
  tree?: ImagoTreeRow[];
  path: string[];
  /** When the open document was last edited, over its title. */
  edited: string;
  /** The open document's blocks. */
  children: ReactNode;
  turns: ImagoTurn[];
  placeholder: string;
  /** Marks the last turn for HeroDemo to play. */
  live?: boolean;
  className?: string;
}

export function ImagoWindow({ label, drive, user, unread, tasksCount, tabs, tree, path, edited, children, turns, placeholder, live, className }: ImagoWindowProps) {
  return (
    <Frame label={label} className={className}>
      <Rail drive={drive} user={user} unread={unread} tasksCount={tasksCount} />
      <div className="imw-stage">
        <TabBar tabs={tabs} />
        <div className="imw-columns">
          {tree ? <div className="imw-pane"><ImagoPagesList drive={drive} rows={tree} /></div> : null}
          <div className="imw-page">
            <ImagoPageHead path={path} leading={tree ? null : <Control icon={PanelLeftOpen} size={16} className="imw-leading" />} />
            <ImagoDocTools />
            <div className="imw-doc">
              <div className="imw-edited">{edited}</div>
              {children}
            </div>
          </div>
          <Chat drive={drive} turns={turns} placeholder={placeholder} live={live} />
        </div>
      </div>
    </Frame>
  );
}
