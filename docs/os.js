// Shows the steps for one kind of computer. Without this script every
// version shows, each under its own name.
const systems = { mac: "Mac", windows: "Windows", linux: "Linux" };
const picker = document.querySelector(".picker");
const agent = navigator.userAgent;

function show(system) {
  document.documentElement.dataset.os = system;
  for (const button of picker.querySelectorAll("button")) {
    button.setAttribute("aria-pressed", String(button.value === system));
  }
}

for (const [value, name] of Object.entries(systems)) {
  const button = document.createElement("button");
  button.type = "button";
  button.value = value;
  button.textContent = name;
  button.onclick = () => show(value);
  picker.append(button);
}
picker.hidden = false;

// Android says Linux too, but nobody is setting up a server on it.
show(/Windows/.test(agent) ? "windows" : /Linux|CrOS/.test(agent) && !/Android/.test(agent) ? "linux" : "mac");
