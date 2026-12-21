// Pin executable bytes in the Agent, not in the optional package being verified.
// Bump independently of the Agent when changing any tool, license or package layout.
export const toolsVersion = '1.0.0';
export const binaryHashes = {
  'linux-x64': {
    rg: 'e62198eb19b136b88c330af83647b5a962cb99b6b1f066758568f12de1974849',
    fd: '9f48273b6c780a5f4f084ef30bc67d98cbd7d10c55c4605cf3a6ee29b741af87',
    dust: '30c00720409a026b1c3629642e3959d3dece2bc8dae1c21588ed1e3cf4f6f58a'
  },
  'linux-arm64': {
    rg: 'c14cdb389f34e504d69e386cfc67d5c5d9a730a990de03ca6910b2a15e30386a',
    fd: 'd0fc407937b8a8aec44f3a80b4a08219ba61dde234590358abb168b44478d493',
    dust: '84d2390233b1858d60c8a8f91b76616f5221765b9d900876789e805e2746ff07'
  },
  'darwin-x64': {
    rg: '0c9a0066db0d26b640777db88045b0ccdd58509a746700e43e1c4ff8707a5ed0',
    fd: 'e3936d70c47bf8439797aa2c6c1ddff868424ff6bc418fc8501e819a2d58ccad',
    dust: 'd06ef13391f303f415e148d95e20365a3ef4dceb6315b392acd12ee99bc0d9d9'
  },
  'darwin-arm64': {
    rg: 'a326a1fb48074202e9ad41e4cd1e389eeea372c8c6f7d7e80da81176d5d9430e',
    fd: '14134aadba85ab2cfe4494d0f44253145f897b77a23fd4d7df2cb4929b53c786'
  },
  'win32-x64': {
    rg: '14231169855ec5205cf5a1b6f1db358ff4aed4247c86b69ce8aae647c77f6680',
    fd: 'fd3d4853da7a319a604e1cb03ede88cbf584edd12b89a0991871fb4d9cd3ba5b',
    dust: 'f5fbdadb8df1c7b3b9f5cb631c0530f9797a73579cbfa9bb8176abbd32c554c6'
  },
  'win32-arm64': {
    rg: 'd33a29a9ef03c9f4c03be9e8d88498e6e2d2e566d64cdbdef97f9afc8f13120c',
    fd: '3d94e5c3f04f1dc4fc0f9836cabf9a087f7b712299fcf1751fdcd055cef408d3'
  }
};
