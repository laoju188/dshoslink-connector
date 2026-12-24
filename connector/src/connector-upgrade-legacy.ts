// Published with connector 0.3.7.
export const HELPER_0110_ARCHIVE = '715fb5cd3af52764111bd1b981b7aff5d208da52bc139e971b407ffc88e01c63'
// Published with connector 0.3.6.
export const HELPER_019_ARCHIVE = 'b7a75be0c338d93bb603eb4ef5433d6b89e7f44ca0530864829b54a46fc0652c'
// The same 0.1.8 archive was shipped by connectors 0.3.3, 0.3.4 and 0.3.5.
export const HELPER_018_ARCHIVE = '15019a271233294774941062eb9dc24e3847bae512d31aea07ce4ce316f564bf'

/** Exact installed files from the public connector archives. Each alternative must match as a whole. */
const helper012 = {
  "package.json": "edbbcc5e9db13db885f154179447fe863b50909c02dc6a9d04e9a71f1609b9c7",
  "cordis.patch.yml": "651e8bebac518a651547a025f3da5739c5ac641ebb64e5887aa8af1064648c7d",
  "index.js": "494a2b241376b17b74b9a6244fe91f9ec66d1504af5aee431c22076a2641f374",
  "typert.js": "d54fb21a26809c691d1eedb15b8752bc40a30bbb5f5a183fab30ab0c88bf2cb6",
  "client.js": "c4351c7e327d0c23d73f2b7ab6637e5c58c6b1b5d30c0ad27d066997d54bb541",
  "LICENSE": "fac3a4ef4aad6c839fc10a87af87b9e5ae2cac0a6b969f83dbb7203abc4788e4",
  "THIRD_PARTY_NOTICES.md": "b54740c492e0deb9fc141e9a0b9d0afc111e5d6a8fd7e841a767753552593bb5"
}
export const KNOWN_LEGACY_HELPERS: Readonly<Record<string, readonly Readonly<Record<string, string>>[]>> = {
  "0.1.0": [{
    "package.json": "424f36d0e76e44f7c5b3f9e00e4c71274b3b1cf0bbd6f5678b71d5a4982e955c",
    "cordis.patch.yml": "651e8bebac518a651547a025f3da5739c5ac641ebb64e5887aa8af1064648c7d",
    "index.js": "c1acf265c87c97ab75240b3541df29fff1eff7f63696cfa5456fa5ad7f417140",
    "typert.js": "d54fb21a26809c691d1eedb15b8752bc40a30bbb5f5a183fab30ab0c88bf2cb6",
    "client.js": "8d30e419d1f902d92a8648f99cf5592d8012994d5dd8722ab03d76a084c21af4",
    "LICENSE": "fac3a4ef4aad6c839fc10a87af87b9e5ae2cac0a6b969f83dbb7203abc4788e4",
    "THIRD_PARTY_NOTICES.md": "45e604affcc6373b8385c320d35e3ae32df994726611eff8189266f6c08eda8d"
  }],
  "0.1.1": [{
    "package.json": "6db108cf3d2387b778ed9bf4eac9e64f6be81ff9e7596f328d6f802791eff6aa",
    "cordis.patch.yml": "651e8bebac518a651547a025f3da5739c5ac641ebb64e5887aa8af1064648c7d",
    "index.js": "d411e260cee733a9efdb0f31b033fa6b0dd5753c104c560540f0ff39d605b681",
    "typert.js": "d54fb21a26809c691d1eedb15b8752bc40a30bbb5f5a183fab30ab0c88bf2cb6",
    "client.js": "8d30e419d1f902d92a8648f99cf5592d8012994d5dd8722ab03d76a084c21af4",
    "LICENSE": "fac3a4ef4aad6c839fc10a87af87b9e5ae2cac0a6b969f83dbb7203abc4788e4",
    "THIRD_PARTY_NOTICES.md": "b54740c492e0deb9fc141e9a0b9d0afc111e5d6a8fd7e841a767753552593bb5"
  }],
  "0.1.3": [{
    "package.json": "e519392508997a56ad6f8f571c4d5ff4c931edb42d59fbb316efe1ed52436102",
    "cordis.patch.yml": "651e8bebac518a651547a025f3da5739c5ac641ebb64e5887aa8af1064648c7d",
    "index.js": "0402f198829e2c53bfef2e086358155b379bdf4e0fd23c323f0e8ea22f04bb65",
    "typert.js": "f9401622e402de5c0702116ecba235a9d9e9ce9da0036f081fc3a7c004e3c4dd",
    "client.js": "bbe88e4c29099eff489956ae2f8970140b77707bcc60af3e254f7eaeabd47355",
    "LICENSE": "fac3a4ef4aad6c839fc10a87af87b9e5ae2cac0a6b969f83dbb7203abc4788e4",
    "THIRD_PARTY_NOTICES.md": "581cb6137453d0f6a9503677297e78ff8c94722618cd19b3fce9e99ea95f51cc"
}],
  "0.1.4": [{
    "package.json": "9f2a2f006c537794cafc48c2a2b19f2eb584ded7102098e794ad33a27ae3b15e",
    "cordis.patch.yml": "651e8bebac518a651547a025f3da5739c5ac641ebb64e5887aa8af1064648c7d",
    "index.js": "be9873b074a8210d38f4b82cedf4059c1c2847961d72a498fdba26d2454ae8b0",
    "typert.js": "a217e5f2a2386635fd64d005581fe659e65de3cf34249408bd726fa2ef409e3b",
    "client.js": "86f3d09c5734a3f09dedc3946bdd8b045378dff213d151367c0f77e1f63387ec",
    "LICENSE": "fac3a4ef4aad6c839fc10a87af87b9e5ae2cac0a6b969f83dbb7203abc4788e4",
    "THIRD_PARTY_NOTICES.md": "472fd9eb054df88e49ce4f6b6b21bbab5aa200fb70815dd8f33941fda8c467d2"
  }],
  "0.1.5": [{
    "package.json": "e252ef59d58230603fcd9ba58a01a65ebf2ea5a3921fa7b58d5243d0dad85d38",
    "cordis.patch.yml": "651e8bebac518a651547a025f3da5739c5ac641ebb64e5887aa8af1064648c7d",
    "index.js": "e209f1b88ce70be6f4ddeb5a3a873bc8c115fa2b26454c0277f8b6370166be7a",
    "typert.js": "4daffc87b22087a2deb01811a93958963b9f6efdd8368f759231c7a45b2afca5",
    "client.js": "7133e5556a9f396eb0b0df91300ad4847e94d94c2810350be4bb7144166dafe1",
    "LICENSE": "fac3a4ef4aad6c839fc10a87af87b9e5ae2cac0a6b969f83dbb7203abc4788e4",
    "THIRD_PARTY_NOTICES.md": "d7d260e63f348bfd637c0fad62973db89bacde25864772a7b951ace1a1178e05"
  }],
  "0.1.10": [{
    "package.json": "e9aba383f4ea1f70c9f21f34b56639706cf239dd873d6878254de4d00dbc0679",
    "cordis.patch.yml": "651e8bebac518a651547a025f3da5739c5ac641ebb64e5887aa8af1064648c7d",
    "index.js": "32da869d2989ff9cbdd4cbd43638bad3cc5e3be10b013384ca3bd1994f6972e5",
    "typert.js": "4daffc87b22087a2deb01811a93958963b9f6efdd8368f759231c7a45b2afca5",
    "client.js": "aec43e570b58ea35dc17a05ee59afc5ee7ee00485bb89cf4e14ad1839036f5db",
    "LICENSE": "fac3a4ef4aad6c839fc10a87af87b9e5ae2cac0a6b969f83dbb7203abc4788e4",
    "THIRD_PARTY_NOTICES.md": "a4481488e3982bc450a66587fe849a842ab78217e1c84d08c9842f1268ac659b"
  }],
  "0.1.9": [{
    "package.json": "10b6380bf3a12b2f229a04674802b93401c4a1f5cc75c4e51b25c8803ae4e390",
    "cordis.patch.yml": "651e8bebac518a651547a025f3da5739c5ac641ebb64e5887aa8af1064648c7d",
    "index.js": "895a1253ba9214895c8269e7fe5744c51eeaa92364e4dae7ff611133058a0c99",
    "typert.js": "4daffc87b22087a2deb01811a93958963b9f6efdd8368f759231c7a45b2afca5",
    "client.js": "aec43e570b58ea35dc17a05ee59afc5ee7ee00485bb89cf4e14ad1839036f5db",
    "LICENSE": "fac3a4ef4aad6c839fc10a87af87b9e5ae2cac0a6b969f83dbb7203abc4788e4",
    "THIRD_PARTY_NOTICES.md": "3db28f7f45305891e8d3ba51fe46b786e0f29ff4c76eb0d137edd071b4b84c6b"
  }],
  "0.1.8": [{
    "package.json": "d663a50d2473db0dcc4ea58b2237a1decd0472b7ca0217cf4e5c2dce5d0d68b0",
    "cordis.patch.yml": "651e8bebac518a651547a025f3da5739c5ac641ebb64e5887aa8af1064648c7d",
    "index.js": "dc45cbb6b3b0db279c3fbddebcbe0f7f4da56601c02b4daa77ef25032ed0d5ad",
    "typert.js": "4daffc87b22087a2deb01811a93958963b9f6efdd8368f759231c7a45b2afca5",
    "client.js": "e579939bb3fb7715390e5dd1505893dcb11278880692f0457b8900ad759ba628",
    "LICENSE": "fac3a4ef4aad6c839fc10a87af87b9e5ae2cac0a6b969f83dbb7203abc4788e4",
    "THIRD_PARTY_NOTICES.md": "aa21c04cbf8a332d168362cf794fd5b1dfe74c0a92f40a2dcb6925d22be4d3e0"
  }],
  "0.1.7": [{
    "package.json": "8651e8122bbcd414d76b37782baf8817fd9bc67ed4aa14f904e6714ebf437bcf",
    "cordis.patch.yml": "651e8bebac518a651547a025f3da5739c5ac641ebb64e5887aa8af1064648c7d",
    "index.js": "87214f00bee65c957419fd260a4059917a973ab80b63d64178c728c712168368",
    "typert.js": "ceb5975b6cecda70a8b841af3a6ce92184bba84fabc2efdf892b1b6a29c306f3",
    "client.js": "60b824bee1906b739937851932f3d70d3a62d9b6195f7305ba7b8c2ea1ac0660",
    "LICENSE": "fac3a4ef4aad6c839fc10a87af87b9e5ae2cac0a6b969f83dbb7203abc4788e4",
    "THIRD_PARTY_NOTICES.md": "d368cf4937b0ff9fc3073629846b831923b4e7e652dc9ecb479ae7dbfd28206a"
  }, {
    "package.json": "8651e8122bbcd414d76b37782baf8817fd9bc67ed4aa14f904e6714ebf437bcf",
    "cordis.patch.yml": "651e8bebac518a651547a025f3da5739c5ac641ebb64e5887aa8af1064648c7d",
    "index.js": "87214f00bee65c957419fd260a4059917a973ab80b63d64178c728c712168368",
    "typert.js": "73b39ea34394e024c5ce963aa08cc4cbef79b6b9ef64c9b4916efb3d2ddac8e1",
    "client.js": "6986dfd167706be5de948e809987b8966782a3da8dc9e9f64eb9a0f145596a43",
    "LICENSE": "fac3a4ef4aad6c839fc10a87af87b9e5ae2cac0a6b969f83dbb7203abc4788e4",
    "THIRD_PARTY_NOTICES.md": "d368cf4937b0ff9fc3073629846b831923b4e7e652dc9ecb479ae7dbfd28206a"
  }],
  "0.1.6": [{
    "package.json": "b13e4102c87523416519a2f08609a7efb2a08f94ad56b312a0cc9fcffa90f24a",
    "cordis.patch.yml": "651e8bebac518a651547a025f3da5739c5ac641ebb64e5887aa8af1064648c7d",
    "index.js": "46436b38be818de08f8f685044d9d4b8bc5690ef670389d9964db1b2cd3abbfe",
    "typert.js": "73b39ea34394e024c5ce963aa08cc4cbef79b6b9ef64c9b4916efb3d2ddac8e1",
    "client.js": "6986dfd167706be5de948e809987b8966782a3da8dc9e9f64eb9a0f145596a43",
    "LICENSE": "fac3a4ef4aad6c839fc10a87af87b9e5ae2cac0a6b969f83dbb7203abc4788e4",
    "THIRD_PARTY_NOTICES.md": "d368cf4937b0ff9fc3073629846b831923b4e7e652dc9ecb479ae7dbfd28206a"
  }],
  "0.1.2": [
    helper012, // 0.2.10, 0.2.11 and 0.2.13
    { ...helper012, // 0.2.12
      "typert.js": "90323e35677ba6c9368d0f67f241605aa2a56808c741a3af1b0c5a922ca8aa93",
      "client.js": "018bd1988a3d690eb90620294251c00c772a09cb38d1eeca5cd21bbd769b11e0"
    }
  ]
}
