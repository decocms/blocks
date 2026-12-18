import { defineEdit } from "@decocms/blocks/edit";
import type { PromoBannerProps } from "./model";

export default function PromoBanner({ title, href, perks = [] }: PromoBannerProps) {
  return (
    <div>
      <a href={href} role="note">
        {title}
      </a>
      {perks.length > 0 && (
        <ul>
          {perks.map((perk, index) => (
            // By position: a new perk's label is blank, and labels may repeat.
            <li key={index}>
              <span>{perk.label}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// In the deco Editor's preview, the banner is edited in place: its title as text, and the perks
// as a list (drag to reorder, remove, "+" to add) whose labels are text too. Production never
// renders it: EditableSection (routes/$.tsx) swaps it in only while the editor edits this section.
export const Edit = defineEdit<PromoBannerProps>(({ Section, Text, List }) => (
  <Section>
    <Text field="title" at="[role=note]" />
    <List field="perks" at="li">
      {(i) => <Text field={`perks[${i}].label`} at="span" />}
    </List>
  </Section>
));
