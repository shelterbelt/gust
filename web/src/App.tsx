import { useEffect, useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, NavLink, Route, Routes, useLocation } from "react-router-dom";

import logoUrl from "./assets/logo.png";
import { Dashboard } from "./pages/Dashboard.js";
import { Deadletter } from "./pages/Deadletter.js";
import { Operations } from "./pages/Operations.js";
import { ReviewedMail } from "./pages/ReviewedMail.js";
import { Training } from "./pages/Training.js";
import "./App.css";

const queryClient = new QueryClient();

const NAV = [
  { to: "/", label: "Dashboard", end: true },
  { to: "/reviewed", label: "Reviewed Mail" },
  { to: "/deadletter", label: "Deadletter" },
  { to: "/operations", label: "Operations" },
  { to: "/training", label: "Training" },
];

function HamburgerIcon() {
  return (
    <svg
      width="22"
      height="22"
      viewBox="0 0 22 22"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      aria-hidden="true"
      focusable="false"
    >
      <line x1="4" y1="7" x2="18" y2="7" />
      <line x1="4" y1="11" x2="18" y2="11" />
      <line x1="4" y1="15" x2="18" y2="15" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg
      width="22"
      height="22"
      viewBox="0 0 22 22"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      aria-hidden="true"
      focusable="false"
    >
      <line x1="6" y1="6" x2="16" y2="16" />
      <line x1="16" y1="6" x2="6" y2="16" />
    </svg>
  );
}

function AppShell() {
  const { pathname } = useLocation();
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => {
    const match = NAV.find((item) =>
      item.end ? pathname === item.to : pathname === item.to || pathname.startsWith(`${item.to}/`),
    );
    document.title = match ? `GuST - ${match.label}` : "GuST";
  }, [pathname]);

  useEffect(() => {
    setMenuOpen(false);
  }, [pathname]);

  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="app-brand">
          <img className="app-brand-logo" src={logoUrl} alt="" aria-hidden="true" />
          <div className="app-brand-text">
            <h1 className="app-brand-name">
              G<span className="app-brand-name-soft">u</span>ST
            </h1>
            <p className="app-brand-tagline">Gmail Smart Tagging</p>
          </div>
        </div>
        <button
          type="button"
          className="app-menu-toggle"
          aria-label={menuOpen ? "Close navigation" : "Open navigation"}
          aria-expanded={menuOpen}
          aria-controls="app-sidebar"
          onClick={() => setMenuOpen((v) => !v)}
        >
          {menuOpen ? <CloseIcon /> : <HamburgerIcon />}
        </button>
      </header>
      <aside
        id="app-sidebar"
        className={menuOpen ? "app-sidebar is-open" : "app-sidebar"}
      >
        <nav className="app-nav" aria-label="Primary">
          {NAV.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.end}
              className={({ isActive }) => (isActive ? "active" : undefined)}
            >
              {item.label}
            </NavLink>
          ))}
        </nav>
        <div className="app-sidebar-footer">Console</div>
      </aside>
      <main className="app-main">
        <Routes>
          <Route path="/" element={<Dashboard />} />
          <Route path="/reviewed" element={<ReviewedMail />} />
          <Route path="/deadletter" element={<Deadletter />} />
          <Route path="/operations" element={<Operations />} />
          <Route path="/training" element={<Training />} />
        </Routes>
      </main>
    </div>
  );
}

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <AppShell />
      </BrowserRouter>
    </QueryClientProvider>
  );
}
