// The commands are wider than most screens, so selecting one by hand
// tends to leave the end behind.
for (const pre of document.querySelectorAll("pre:not(.screen)")) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = "Copy";
  button.onclick = async () => {
    try {
      await navigator.clipboard.writeText(pre.querySelector("code").textContent);
      button.textContent = "Copied";
    } catch {
      getSelection().selectAllChildren(pre.querySelector("code"));
      button.textContent = /Mac/.test(navigator.userAgent) ? "Press ⌘C" : "Press Ctrl C";
    }
    setTimeout(() => { button.textContent = "Copy"; }, 2000);
  };
  pre.append(button);
}
