import Modal from "../forms/Modal";

interface ShortcutItem {
  keys: string[];
  label: string;
}

const PLAYBACK_SHORTCUTS: ShortcutItem[] = [
  { keys: ["Space", "K"], label: "Play / Pause" },
  { keys: ["←", "→"], label: "Seek backward / forward 5s" },
  { keys: ["↑", "↓"], label: "Volume up / down" },
  { keys: ["Shift", "N"], label: "Next track" },
  { keys: ["Shift", "P"], label: "Previous track" },
  { keys: ["M"], label: "Mute / Unmute" },
];

const NAVIGATION_SHORTCUTS: ShortcutItem[] = [
  { keys: ["/", "⌘K"], label: "Focus search" },
  { keys: ["Esc"], label: "Close Now Playing or modal" },
  { keys: ["?"], label: "Toggle keyboard shortcuts" },
];

function ShortcutGroup({ title, items }: { title: string; items: ShortcutItem[] }) {
  return (
    <div className="space-y-2">
      <h3 className="text-xs font-semibold uppercase tracking-wider text-gray-400">
        {title}
      </h3>
      <ul className="space-y-1.5">
        {items.map((item) => (
          <li
            key={item.label}
            className="flex items-center justify-between gap-4 rounded bg-white/5 px-3 py-2 text-sm text-gray-200"
          >
            <span>{item.label}</span>
            <span className="flex shrink-0 items-center gap-1">
              {item.keys.map((key) => (
                <kbd
                  key={key}
                  className="rounded border border-white/15 bg-black/50 px-1.5 py-0.5 text-xs font-medium text-gray-200"
                >
                  {key}
                </kbd>
              ))}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

interface KeyboardShortcutsModalProps {
  open: boolean;
  onClose: () => void;
}

const KeyboardShortcutsModal = ({ open, onClose }: KeyboardShortcutsModalProps) => (
  <Modal title="Keyboard shortcuts" open={open} onClose={onClose}>
    <div className="space-y-5">
      <ShortcutGroup title="Playback" items={PLAYBACK_SHORTCUTS} />
      <ShortcutGroup title="Navigation" items={NAVIGATION_SHORTCUTS} />
    </div>
  </Modal>
);

export default KeyboardShortcutsModal;
