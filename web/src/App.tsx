import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, NavLink, Route, Routes } from "react-router-dom";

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

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <div className="app-shell">
          <aside className="app-sidebar">
            <div className="app-brand">
              <img className="app-brand-logo" src={logoUrl} alt="" aria-hidden="true" />
              <h1 className="app-brand-name">GuST</h1>
            </div>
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
            <div className="app-sidebar-footer">ops console</div>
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
      </BrowserRouter>
    </QueryClientProvider>
  );
}
