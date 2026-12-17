// The site's widgets, by the name a type's `@widget` gives (model.ts). The deco Editor shows one
// in place of the field's default form, framing /deco/widgets/<name> (routes/deco/widgets/$name.tsx).
import { defineWidget } from "@decocms/blocks/widget";
import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { HotspotBanner } from "./model";

/** Picks the image, adds a pin where you click it (in % of its size), names each pin's product. */
const hotspots = defineWidget<HotspotBanner>(({ value, onChange, readOnly, pickAsset }) => {
  // Read after an await: an `init` may replace `value` while the picker is open.
  const latest = useRef(value);
  latest.current = value;
  const [picking, setPicking] = useState(false);
  const chooser = useRef<HTMLButtonElement>(null);
  const image = value?.image ?? "";
  const pins = value?.pins ?? [];
  const save = (next: Partial<HotspotBanner>) => {
    const current = latest.current;
    onChange({ ...current, image: current?.image ?? "", pins: current?.pins ?? [], ...next });
  };
  const percent = (offset: number, size: number) => Math.round((offset / size) * 1000) / 10;
  return (
    <div>
      <button
        ref={chooser}
        type="button"
        disabled={readOnly || picking}
        onClick={async () => {
          setPicking(true);
          const url = await pickAsset({ accept: "image" });
          flushSync(() => setPicking(false)); // enabled before it takes focus back
          chooser.current?.focus();
          if (url) save({ image: url });
        }}
      >
        {image ? "Change image" : "Choose image"}
      </button>
      {image && (
        <button
          type="button"
          disabled={readOnly}
          aria-label="Add a pin where you click"
          style={{ position: "relative", display: "block", width: "100%", padding: 0, border: 0 }}
          onClick={(event) => {
            const box = event.currentTarget.getBoundingClientRect();
            const x = percent(event.clientX - box.left, box.width);
            const y = percent(event.clientY - box.top, box.height);
            save({ pins: [...pins, { x, y, product: "" }] });
          }}
        >
          <img src={image} alt="" style={{ display: "block", width: "100%" }} />
          {pins.map((pin, index) => (
            <span key={index} style={{ position: "absolute", left: `${pin.x}%`, top: `${pin.y}%` }}>
              {index + 1}
            </span>
          ))}
        </button>
      )}
      <ol>
        {pins.map((pin, index) => (
          <li key={index}>
            <input
              aria-label={`Product of pin ${index + 1}`}
              value={pin.product}
              readOnly={readOnly}
              onChange={(event) => {
                const product = event.target.value;
                save({ pins: pins.map((p, i) => (i === index ? { ...p, product } : p)) });
              }}
            />
            <button
              type="button"
              disabled={readOnly}
              onClick={() => save({ pins: pins.filter((_, i) => i !== index) })}
            >
              Remove
            </button>
          </li>
        ))}
      </ol>
    </div>
  );
});

export const widgets = { hotspots };
