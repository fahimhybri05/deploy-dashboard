import { ZKTecoClient } from "@graphland/zkteco";

const zk = new ZKTecoClient({
  ip: "192.168.0.241",
  port: 4370,        // device TCP port (default: 4370)
  timeout: 10000,
  commKey: 0,        // device CommKey password (default: 0)
});

await zk.connect();

const info = await zk.getInfo();
console.log( info ); // { userCounts, logCounts, logCapacity }

const all = await zk.getAttendances();
console.log( all );

await zk.disconnect();