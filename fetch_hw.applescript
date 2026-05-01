-- Fetches ALL reminders from ALL lists so Python can sort through them.
-- Output: listName|||title|||dueDate|||completed###

tell application "Reminders"
	set out to ""
	repeat with l in lists
		set lname to name of l
		repeat with r in reminders of l
			set rname to name of r
			set rdue to ""
			try
				set rdue to due date of r as string
			end try
			set rdone to completed of r as string
			set out to out & lname & "|||" & rname & "|||" & rdue & "|||" & rdone & "###"
		end repeat
	end repeat
	return out
end tell
