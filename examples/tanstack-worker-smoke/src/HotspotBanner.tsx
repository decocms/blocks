import type { HotspotBannerProps } from "./model";

export default function HotspotBanner({ banner: { image, pins } }: HotspotBannerProps) {
  return (
    <figure style={{ position: "relative", margin: 0 }}>
      <img src={image} alt="" style={{ display: "block", width: "100%" }} />
      {pins.map((pin, index) => (
        <a
          key={index}
          href={`/${pin.product}/p`}
          aria-label={pin.product}
          style={{ position: "absolute", left: `${pin.x}%`, top: `${pin.y}%` }}
        >
          ●
        </a>
      ))}
    </figure>
  );
}
