document.getElementById("f").onsubmit = async (e) => {
  e.preventDefault();
  const token = e.target.token.value.trim();
  const msg = document.getElementById("msg");
  msg.hidden = true;
  const r = await fetch("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token }),
  });
  if (r.ok) return location.replace("/");
  const d = await r.json().catch(() => ({}));
  msg.textContent = d.error || "Invalid token";
  msg.hidden = false;
};
