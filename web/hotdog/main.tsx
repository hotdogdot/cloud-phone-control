import { hydrateRoot } from "react-dom/client";
import { Dashboard } from "./Dashboard";
import "./dashboard.css";

const root = document.getElementById("root");
if (!root) throw new Error("Dashboard root is missing");
hydrateRoot(root, <Dashboard />);
