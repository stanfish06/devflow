using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "dispatcher", worker = (
      modules = [(name = "worker.js", esModule = embed "worker.js")],
      compatibilityDate = "2026-12-03",
      bindings = [
        (name = "JOBS", durableObjectNamespace = "Job"),
        (name = "RUNNER", service = "runner"),
      ],
      durableObjectNamespaces = [(className = "Job", uniqueKey = "devflow-dispatch-prototype-v1", enableSql = true)],
      durableObjectStorage = (localDisk = "state"),
    )),
    (name = "runner", external = (address = "127.0.0.1:RUNNER_PORT", http = ())),
    (name = "state", disk = (path = "state", writable = true)),
  ],
  sockets = [(name = "http", address = "127.0.0.1:48741", http = (), service = "dispatcher")],
);
