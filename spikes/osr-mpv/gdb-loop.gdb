set pagination off
set confirm off
set $n = 0
break g_main_context_iteration
commands
silent
set $n = $n + 1
printf "--- hit %d may_block=%d\n", $n, $rsi
bt 6
if $n >= 25
  delete
  detach
  quit
end
continue
end
continue
