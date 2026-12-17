// The site's widgets, by the name a type's `@widget` gives (model.ts). The deco Editor shows
// one above the field's default form, framing /deco/widgets/<name> (routes/deco/widgets/$name.tsx).
import { defineWidget } from "@decocms/blocks/widget";
import type { HotspotBanner } from "./model";

/** Click the image to add a pin there, in % of its size; the form below names each pin's product. */
const hotspots = defineWidget<HotspotBanner>(({ value, onChange, readOnly }) => {
  if (!value?.image) return <p>Choose the image in the form below, then click it to add pins.</p>;
  const pins = value.pins ?? [];
  const percent = (offset: number, size: number) => Math.round((offset / size) * 1000) / 10;
  return (
    <button
      type="button"
      disabled={readOnly}
      aria-label="Add a pin where you click"
      style={{ position: "relative", display: "block", width: "100%", padding: 0, border: 0 }}
      onClick={(event) => {
        const box = event.currentTarget.getBoundingClientRect();
        const pin = {
          x: percent(event.clientX - box.left, box.width),
          y: percent(event.clientY - box.top, box.height),
          product: "",
        };
        onChange({ ...value, pins: [...pins, pin] });
      }}
    >
      <img src={value.image} alt="" style={{ display: "block", width: "100%" }} />
      {pins.map((pin, index) => (
        <span key={index} style={{ position: "absolute", left: `${pin.x}%`, top: `${pin.y}%` }}>
          {index + 1}
        </span>
      ))}
    </button>
  );
});

export const widgets = { hotspots };
