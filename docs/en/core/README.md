# Core Capabilities

Core does not explain basic Agent concepts. It answers a different question:

> What special capabilities does ScienceDiscovery add on top of a general Agent?

If you are new to Agent systems, start with the [end-to-end walkthrough](../getting-started/quick-start.md), which exercises Agent loops, Tools, Skills, Specialists, Workspaces, and Artifacts as it goes.

ScienceDiscovery's differentiated capabilities fall into three areas.

## 1. Exploration and optimization: making research iterative

### [Idea Tree](idea-tree.md)

For open-ended questions, ScienceDiscovery can explore multiple candidate directions, design approaches, and use feedback to guide further investigation.

### [RSI for scientific artifacts](evolve.md)

For an evaluable artifact, ScienceDiscovery can generate candidates, assess them, and select improved versions through iterative optimization.

Idea Tree asks:

> What should we explore next?

RSI asks:

> How can the current solution become better?

---

## 2. Scientific trust: making results traceable and reviewable

### [ScienceMemory and Reviewer](science-memory-reviewer.md)

Research results need more than generation. They need answers to:

- Where did this conclusion come from?
- Which evidence supports it?
- Which parts need further review?

ScienceMemory records relationships across the research process. Reviewer helps identify issues in delivered artifacts.

---

## 3. Research execution foundation

These capabilities are the building blocks of an Agent workflow; these pages describe ScienceDiscovery's implementation and usage.

### [Scientific execution environment and workspaces](execution-workspaces.md)

Provides code execution, file management, and research environments.

### [Scientific MCP and Skills](mcp-skills.md)

MCP connects external tools and data. Skills provide reusable research methods.

### [Specialists](specialists.md)

Packages responsibilities, methods, and tools into reusable research roles.

### [Agent Team research collaboration](agent-team.md)

Uses `science-research-team` to coordinate specialist roles through research, analysis, review, and reporting.

### [Handwriting and sketches](handwriting.md)

Write or sketch in the composer, or attach a photo, and have a model that reads images turn it into text with LaTeX for your message.

These capabilities answer:

> How does an Agent perform research tasks?

Idea Tree, RSI, ScienceMemory, and Reviewer answer:

> Why is ScienceDiscovery designed for scientific research?

## Where to go next

- Understand complete workflows: [Domain guides](../domains/literature-research.md)
- Extend capabilities: [Create and use custom Specialists](../advanced-setup/configure-specialists.md), [import and manage research Skills](../advanced-setup/configure-skills.md), or [configure custom MCP servers](../advanced-setup/configure-custom-mcp.md)
- Understand implementation: [Developer documentation](../developer-docs/README.md)
