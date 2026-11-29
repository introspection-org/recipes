fun Setup(n: int, fixed: bool) {
  var root: Root;
  announce eSpecInit, n;
  root = new Root((n = n, fixed = fixed));
  new Sender((root = root, n = n));
}

machine TestToday3 { start state Init { entry { Setup(3, false); } } }
machine TestFixed2 { start state Init { entry { Setup(2, true); } } }
machine TestFixed3 { start state Init { entry { Setup(3, true); } } }
machine TestFixed4 { start state Init { entry { Setup(4, true); } } }
machine TestFixed6 { start state Init { entry { Setup(6, true); } } }
machine TestFixed8 { start state Init { entry { Setup(8, true); } } }

test tcToday3 [main=TestToday3]: assert InOrder in { Root, Sender, TestToday3 };
test tcFixed2 [main=TestFixed2]: assert InOrder in { Root, Sender, TestFixed2 };
test tcFixed3 [main=TestFixed3]: assert InOrder in { Root, Sender, TestFixed3 };
test tcFixed4 [main=TestFixed4]: assert InOrder in { Root, Sender, TestFixed4 };
test tcFixed6 [main=TestFixed6]: assert InOrder in { Root, Sender, TestFixed6 };
test tcFixed8 [main=TestFixed8]: assert InOrder in { Root, Sender, TestFixed8 };
test tcWitness3 [main=TestFixed3]: assert InOrder, NotAllRead in { Root, Sender, TestFixed3 };
