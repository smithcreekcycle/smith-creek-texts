import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import { api } from "./api.js";

export default async () => {
  render(<Tile />, document.body);
};

// The home-screen tile: "Texts", with how many conversations need a reply.
function Tile() {
  const [count, setCount] = useState(null);

  useEffect(() => {
    let stopped = false;
    async function refresh() {
      try {
        const s = await api.summary();
        if (!stopped) setCount(s.needsReply);
      } catch {
        if (!stopped) setCount(null);
      }
    }
    refresh();
    const timer = setInterval(refresh, 60000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, []);

  const subheading =
    count == null ? "Customer texts" : count === 0 ? "All caught up" : `${count} need${count === 1 ? "s" : ""} a reply`;
  return (
    <s-tile
      heading="Texts"
      subheading={subheading}
      itemCount={count ? count : undefined}
      tone={count ? "accent" : "auto"}
      onClick={() => shopify.action.presentModal()}
    />
  );
}
